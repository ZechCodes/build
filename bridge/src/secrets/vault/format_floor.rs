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
pub const SUPPORTED_FORMAT: u32 = 1;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) struct FormatFloor(Uuid);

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
        Err(SecretError::Unavailable)
    }

    fn read_in(directory: &File) -> Result<Option<Self>> {
        let Some(file) = missing_as_none(private_file(directory, FILE_NAME))? else {
            return Ok(None);
        };
        validate_private(directory, FileType::Directory, 0o700)?;
        let mut record = String::new();
        file.take(65).read_to_string(&mut record)?;
        let prefix = format!("{SUPPORTED_FORMAT}\n");
        let generation = record
            .strip_prefix(&prefix)
            .and_then(|record| record.strip_suffix('\n'))
            .ok_or(SecretError::Unavailable)?;
        parse_generation(generation).map(Some)
    }

    pub(crate) fn from_database(connection: &Connection) -> Result<Option<Self>> {
        let generation: Option<String> = connection
            .query_row(
                "SELECT value FROM meta WHERE key='secret_vault_edit_generation'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let Some(generation) = generation else {
            return Ok(None);
        };
        let schema: i64 = connection.query_row(
            "SELECT CAST(value AS INTEGER) FROM meta WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )?;
        if schema < SECRET_VAULT_EDIT_SCHEMA_VERSION {
            return Err(SecretError::Unavailable);
        }
        parse_generation(&generation).map(Some)
    }
}

fn missing_as_none<T>(result: Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(SecretError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn parse_generation(generation: &str) -> Result<FormatFloor> {
    let uuid = Uuid::parse_str(generation).map_err(|_| SecretError::Unavailable)?;
    if uuid.to_string() != generation {
        return Err(SecretError::Unavailable);
    }
    Ok(FormatFloor(uuid))
}

impl Vault {
    /// Called as the final barrier in the FULL transaction. An interrupted
    /// commit can leave the disk floor ahead; reopening then needs forward
    /// repair. Reverting the floor on an ambiguous commit could expose old data.
    pub(in crate::secrets) fn advance_format_floor(&self, tx: &Transaction<'_>) -> Result<()> {
        self.validate_key()?;
        if FormatFloor::read_in(&self.directory)? != FormatFloor::from_database(tx)? {
            return Err(SecretError::Unavailable);
        }
        let floor = FormatFloor(Uuid::new_v4());
        tx.execute(
            "UPDATE meta SET value=?1 WHERE key='schema_version' AND CAST(value AS INTEGER)<?1",
            [SECRET_VAULT_EDIT_SCHEMA_VERSION],
        )?;
        tx.execute(
            "INSERT INTO meta(key,value) VALUES('secret_vault_edit_generation',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [floor.0.to_string()],
        )?;
        self.persist_format_floor(floor)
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
            writeln!(file, "{SUPPORTED_FORMAT}\n{}", floor.0)?;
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
