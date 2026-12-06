//! A database edit generation is paired with a durable file outside SQLite.
use super::{io, open_state_root, private_file, validate_private, Vault, READ_FLAGS};
use crate::secrets::{Result, SecretError};
use crate::store::SECRET_VAULT_EDIT_SCHEMA_VERSION;
use rusqlite::{Connection, OptionalExtension, Transaction};
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags};
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use uuid::Uuid;

const FILE_NAME: &str = "format-floor";
const LEGACY_BLOBS: u32 = 1;
const IMMUTABLE_VERSIONS: u32 = 2;
pub const SUPPORTED_FORMAT: u32 = IMMUTABLE_VERSIONS;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) struct FormatFloor {
    required_format: u32,
    generation: Uuid,
}

impl FormatFloor {
    pub(crate) fn read(state_root: &Path) -> Result<Option<Self>> {
        let Some(root) = missing_as_none(open_state_root(state_root))? else {
            return Ok(None);
        };
        let directory = io(fs::openat(
            &root,
            "secrets",
            READ_FLAGS | OFlags::DIRECTORY,
            Mode::empty(),
        ))
        .map(File::from);
        let Some(directory) = missing_as_none(directory)? else {
            return Ok(None);
        };
        Self::read_in(&directory)
    }

    pub(in crate::secrets) fn admit_open(state_root: &Path, database: Option<Self>) -> Result<()> {
        let disk = Self::read(state_root)?;
        if disk == database || (disk.is_none() && Vault::key_is_absent(state_root)?) {
            return Ok(());
        }
        Err(SecretError::VaultFormatFloor)
    }

    fn read_in(directory: &File) -> Result<Option<Self>> {
        let Some(file) = missing_as_none(private_file(directory, FILE_NAME))? else {
            return Ok(None);
        };
        validate_private(directory, FileType::Directory, 0o700)?;
        let mut record = String::new();
        file.take(65).read_to_string(&mut record)?;
        Self::parse(&record).map(Some)
    }

    pub(crate) fn from_database(connection: &Connection) -> Result<Option<Self>> {
        let floor: Option<String> = connection
            .query_row(
                "SELECT value FROM meta WHERE key='secret_vault_format_floor'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let Some(floor) = floor else {
            return Ok(None);
        };
        let schema: i64 = connection.query_row(
            "SELECT CAST(value AS INTEGER) FROM meta WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )?;
        if schema < SECRET_VAULT_EDIT_SCHEMA_VERSION {
            return Err(SecretError::VaultFormatFloor);
        }
        Self::parse(&floor).map(Some)
    }

    pub(crate) fn required_format(self) -> u32 {
        self.required_format
    }

    fn parse(record: &str) -> Result<Self> {
        let (format, generation) = record
            .strip_suffix('\n')
            .and_then(|record| record.split_once('\n'))
            .ok_or(SecretError::VaultFormatFloor)?;
        let required_format = format.parse().map_err(|_| SecretError::VaultFormatFloor)?;
        if !(LEGACY_BLOBS..=SUPPORTED_FORMAT).contains(&required_format) {
            return Err(SecretError::VaultFormatFloor);
        }
        let uuid = Uuid::parse_str(generation).map_err(|_| SecretError::VaultFormatFloor)?;
        if uuid.to_string() != generation {
            return Err(SecretError::VaultFormatFloor);
        }
        Ok(Self {
            required_format,
            generation: uuid,
        })
    }

    fn encode(self) -> String {
        format!("{}\n{}\n", self.required_format, self.generation)
    }
}

fn missing_as_none<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(SecretError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn selected_format(connection: &Connection) -> Result<u32> {
    // The partial index on active_blob_id makes this an existence probe.
    let has_versions = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM secret_records WHERE active_blob_id IS NOT NULL)",
        [],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(if has_versions {
        IMMUTABLE_VERSIONS
    } else {
        LEGACY_BLOBS
    })
}

#[derive(Clone, Copy)]
pub(in crate::secrets) struct FloorTransition {
    previous: Option<FormatFloor>,
    next: FormatFloor,
}

impl Vault {
    /// Record the new generation inside the transaction that selects the blob.
    pub(in crate::secrets) fn stage_format_floor(
        &self,
        tx: &Transaction<'_>,
    ) -> Result<FloorTransition> {
        self.validate_key()?;
        let previous = FormatFloor::from_database(tx)?;
        if FormatFloor::read_in(&self.directory)? != previous {
            return Err(SecretError::VaultFormatFloor);
        }
        let next = FormatFloor {
            required_format: previous
                .map_or(LEGACY_BLOBS, FormatFloor::required_format)
                .max(selected_format(tx)?),
            generation: Uuid::new_v4(),
        };
        tx.execute(
            "UPDATE meta SET value=?1 WHERE key='schema_version' AND CAST(value AS INTEGER)<?1",
            [SECRET_VAULT_EDIT_SCHEMA_VERSION],
        )?;
        let changed = tx.execute(
            "INSERT INTO meta(key,value) VALUES('secret_vault_format_floor',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [next.encode()],
        )?;
        if changed != 1 || FormatFloor::from_database(tx)? != Some(next) {
            return Err(SecretError::VaultFormatFloor);
        }
        Ok(FloorTransition { previous, next })
    }

    pub(in crate::secrets) fn sync_edit_floor(&self, transition: FloorTransition) -> Result<()> {
        self.persist_format_floor(transition.next)
    }

    /// Only the same live writer can prove that the selecting transaction
    /// rolled back. A startup or restore mismatch remains fail-closed.
    pub(in crate::secrets) fn recover_edit_floor(
        &self,
        connection: &Connection,
        transition: FloorTransition,
    ) -> Result<()> {
        let previous_format = transition
            .previous
            .map_or(LEGACY_BLOBS, FormatFloor::required_format);
        if FormatFloor::from_database(connection)? != transition.previous
            || selected_format(connection)? > previous_format
        {
            return Err(SecretError::VaultFormatFloor);
        }
        let current = FormatFloor::read_in(&self.directory)?;
        if current == transition.previous {
            return self.directory.sync_all().map_err(Into::into);
        }
        if current != Some(transition.next) {
            return Err(SecretError::VaultFormatFloor);
        }
        match transition.previous {
            Some(previous) => self.persist_format_floor(previous),
            None => {
                io(fs::unlinkat(&self.directory, FILE_NAME, AtFlags::empty()))?;
                self.directory.sync_all()?;
                Ok(())
            }
        }
    }

    pub(in crate::secrets) fn restore_format_floor(&self, floor: FormatFloor) -> Result<()> {
        match FormatFloor::read_in(&self.directory)? {
            None => self.persist_format_floor(floor),
            Some(current) if current == floor => {
                private_file(&self.directory, FILE_NAME)?.sync_all()?;
                self.directory.sync_all()?;
                Ok(())
            }
            Some(_) => Err(SecretError::Unavailable),
        }
    }

    fn persist_format_floor(&self, floor: FormatFloor) -> Result<()> {
        let directory = &self.directory;
        validate_private(directory, FileType::Directory, 0o700)?;
        let temporary = format!(".format-floor-{}", Uuid::new_v4());
        let mut file = File::from(io(fs::openat(
            directory,
            temporary.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        ))?);
        let result = (|| {
            validate_private(&file, FileType::RegularFile, 0o600)?;
            file.write_all(floor.encode().as_bytes())?;
            file.sync_all()?;
            io(fs::renameat(
                directory,
                temporary.as_str(),
                directory,
                FILE_NAME,
            ))?;
            directory.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::unlinkat(directory, temporary.as_str(), AtFlags::empty());
        }
        result
    }
}
