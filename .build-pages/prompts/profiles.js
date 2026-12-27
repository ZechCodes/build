const ROOT = "agent-prompts";
const STANDARD = "standard";
const files = window.build.files;
const string = value => typeof value === "string";
const row = (...keys) => value => value && keys.every(key => string(value[key]));
const sections = [
  { key: "prompt", title: "Prompt", fields: ["title", "text"], identity: "id", check: row("id", "title", "text") },
  { key: "tools", title: "Tools", fields: ["description"], identity: "name", check: row("name", "arguments", "description") },
  {
    key: "examples", title: "Examples", fields: ["user", "agent"], check: row("user", "agent"),
    detail: "Voice follows the style of these answers. To change how it talks, edit the example answers too.",
  },
  {
    key: "notes", title: "Notes", fields: ["title", "text"], identity: "id", check: row("id", "title", "text"),
    detail: "Voice adds the square brackets when it uses a note.",
  },
];

function formatOne(text) {
  const value = JSON.parse(text);
  if (!value || value.format !== 1) throw new Error("Expected a format 1 JSON file.");
  return value;
}

function profileData(text) {
  const value = formatOne(text);
  if (value.deleted === true) return value;
  if (!row("name", "about")(value)) throw new Error("A profile needs a name and description.");
  for (const { key, check, identity } of sections) {
    const rows = value[key];
    if (!Array.isArray(rows) || !rows.every(check)) throw new Error(`The ${key} section has an invalid entry.`);
    if (identity && new Set(rows.map(entry => entry[identity])).size !== rows.length) {
      throw new Error(`The ${key} section has duplicate entries.`);
    }
  }
  if (!value.prompt.some(entry => entry.id === "tools")) throw new Error("The Prompt section needs its tools entry.");
  return value;
}

function fieldKey(group, identity, field) {
  return JSON.stringify([group, identity, field]);
}

function fieldOf(profile, key) {
  const [group, identity, field] = JSON.parse(key);
  if (!group) return profile && { entry: profile, field };
  if (profile?.deleted) return null;
  const rows = profile?.[group];
  if (!rows) return null;
  const entry = typeof identity === "number" ? rows[identity]
    : rows.find(row => (group === "tools" ? row.name : row.id) === identity);
  return entry && { entry, field };
}

function fieldValue(profile, key) {
  const found = fieldOf(profile, key);
  return found?.entry[found.field];
}

function ensureField(profile, key, inherited) {
  const existing = fieldOf(profile, key);
  if (existing || !inherited || profile.deleted) return existing;
  const [group] = JSON.parse(key);
  profile[group].push(structuredClone(inherited));
  return fieldOf(profile, key);
}

function applyEdits(profile, edits, inherited) {
  const updated = structuredClone(profile);
  for (const [key, value] of edits) {
    const found = ensureField(updated, key, inherited.get(key));
    if (!found) throw new Error("An edited field was removed on disk. Copy your text before reloading.");
    found.entry[found.field] = value;
  }
  return updated;
}

const nameKey = fieldKey("", "", "name");
const missing = error => error.code === "NOT_FOUND";

async function readProfile(path) {
  try {
    const version = await files.read(path);
    try {
      return { ...version, value: profileData(version.text) };
    } catch (error) {
      return { ...version, error };
    }
  } catch (error) {
    return { error };
  }
}

class ProfileFile {
  constructor(path, changed, canRefresh) {
    this.path = path;
    this.changed = changed;
    this.canRefresh = canRefresh;
    this.pending = new Map();
    this.inherited = new Map();
    this.state = {};
    this.needsRead = true;
    this.stop = files.onChange(path, () => {
      this.needsRead = true;
      void this.refresh();
    });
  }

  get edited() { return this.pending.size > 0; }

  get value() { return this.draft ?? this.state.value; }

  edit(key, value, { now = false, inherited } = {}) {
    this.draft ??= structuredClone(this.state.value);
    const found = ensureField(this.draft, key, inherited);
    if (inherited) this.inherited.set(key, inherited);
    found.entry[found.field] = value;
    this.pending.set(key, value);
    this.writeError = null;
    this.changed(this);
    clearTimeout(this.timer);
    if (now) return this.save();
    this.timer = setTimeout(() => void this.save(), 260);
  }

  canRead() {
    return this.needsRead && !this.saving && !this.edited && this.canRefresh(this);
  }

  async refresh() {
    if (this.readJob) return this.readJob;
    if (!this.canRead()) return;
    this.needsRead = false;
    this.readJob = readProfile(this.path);
    const next = await this.readJob;
    this.readJob = null;
    if (this.edited && (this.state.revision !== next.revision || next.error)) {
      this.setConflict(next);
    } else {
      this.state = next;
      this.changed(this);
    }
    if (this.edited && !this.conflict) await this.save();
    else if (this.needsRead) void this.refresh();
  }

  setConflict(next) {
    this.conflict = next;
    this.changed(this);
  }

  canSave() {
    return this.edited && !this.readJob && !this.saving && !this.conflict && !this.resolving;
  }

  async save() {
    clearTimeout(this.timer);
    if (!this.canSave()) return;
    this.saving = true;
    this.writeError = null;
    this.changed(this);
    try {
      await this.writePending();
    } catch (error) {
      this.handleWriteError(error);
    } finally {
      this.saving = false;
      this.changed(this);
    }
    if (this.state.value?.deleted) return;
    if (this.edited && !this.writeError && !this.conflict) return this.save();
    void this.refresh();
  }

  async writePending() {
    const snapshot = new Map(this.pending);
    const value = structuredClone(this.draft);
    const saved = await files.writeJson(this.path, value);
    this.state = { ...saved, value };
    for (const [key, written] of snapshot) {
      if (this.pending.get(key) !== written) continue;
      this.pending.delete(key);
      this.inherited.delete(key);
    }
    if (!this.edited) this.draft = null;
  }

  handleWriteError(error) {
    if (error.code !== "CONFLICT") {
      this.writeError = error;
      return;
    }
    const current = error.current;
    if (!current) {
      this.setConflict({ error: new Error("Build couldn’t read the current file.") });
      return;
    }
    try {
      this.setConflict({ ...current, value: profileData(current.text) });
    } catch (error) {
      this.setConflict({ ...current, error });
    }
  }

  async remove() {
    const value = { ...this.state.value, deleted: true };
    try {
      const saved = await files.writeJson(this.path, value);
      this.state = { ...saved, value };
      this.changed(this);
    } catch (error) {
      this.needsRead = true;
      throw error;
    }
  }

  async resolve(keep) {
    if (this.resolving) return;
    this.resolving = true;
    this.resolveError = null;
    try {
      await this.resolveFromDisk(keep);
    } catch (error) {
      this.resolveError = error;
    } finally {
      this.resolving = false;
      this.changed(this);
    }
    if (keep && !this.conflict) await this.save();
  }

  async resolveFromDisk(keep) {
    const shown = this.conflict;
    const latest = await readProfile(this.path);
    if (!keep) {
      this.pending.clear();
      this.inherited.clear();
      this.draft = null;
    } else {
      // If the file changed again while the choice was open, show the new
      // version before advancing the draft. A write still compares revisions.
      if (shown.revision !== latest.revision || Boolean(shown.error) !== Boolean(latest.error)) {
        this.setConflict(latest);
        return;
      }
      if (latest.error || latest.value.deleted) {
        throw new Error("The file on disk can’t be merged. Copy your text before reloading.");
      }
      this.draft = applyEdits(latest.value, this.pending, this.inherited);
    }
    this.state = latest;
    this.conflict = null;
    this.writeError = null;
  }
}
