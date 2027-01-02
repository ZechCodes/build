// A source belongs to every project using it. Keep unrelated folders and
// repositories available for creation and suppress only private sources.
import { allProjects, visibleProjects } from "./spaceView.js";

function privateValues(deviceId, valueOf) {
  const projects = allProjects(deviceId);
  const shown = new Set(visibleProjects(projects, deviceId));
  const visible = new Set(), hidden = new Set();
  for (const project of projects) {
    const collection = shown.has(project) ? visible : hidden;
    for (const source of [project, ...(project.sources || []), ...(project.added_sources || [])]) {
      const value = valueOf(source);
      if (value) collection.add(value);
    }
  }
  for (const value of visible) hidden.delete(value);
  return hidden;
}

export function visibleFolders(deviceId, listing) {
  const hidden = privateValues(deviceId, source => source.path);
  if (!hidden.size) return listing;
  if (hidden.has(listing.path)) return null;
  return { ...listing, entries: listing.entries.filter(entry => !hidden.has(entry.path)) };
}

// GitHub's picker identifies the same repository by SSH and HTTPS.
const remoteKey = remote => remote?.replace(/\.git\/?$/i, "").toLowerCase();

export function visibleRepositories(deviceId, repositories) {
  const hidden = privateValues(deviceId, source => remoteKey(source.remote));
  return hidden.size ? repositories.filter(repo =>
    !hidden.has(remoteKey(repo.ssh_url)) && !hidden.has(remoteKey(repo.url))) : repositories;
}
