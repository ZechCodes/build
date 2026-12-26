// Finding a setting by what it is called or what a person might call it. The
// entries are names only: no value, fingerprint or address a setting holds is
// ever searched or shown.

/** `control` selects what a result puts focus on, or null for the category. */
export const setting = (category, name, control, synonyms) => ({ category, name, control, synonyms });

/** One that people look for here and that is kept in other settings: `trail` is
 *  what those are called, and `place` the category of theirs that holds it. */
export const settingElsewhere = (trail, place, route, name, control, synonyms) => ({ trail, place, route, name, control, synonyms });

const words = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const startsOne = (known, term) => known.some((word) => word.startsWith(term));
const named = (entry, terms) => terms.every((term) => startsOne(words(entry.name), term));

/** A search over `settings`: every one whose words start with every word asked
 *  for, with those that match by their own name first. */
export function settingsSearch(categories, settings) {
  const searchable = ({ category, name, synonyms }) => words(`${name} ${categories.get(category) ?? ""} ${synonyms}`);
  return (query) => {
    const terms = words(query);
    if (!terms.length) return [];
    const found = settings.filter((entry) => {
      const known = searchable(entry);
      return terms.every((term) => startsOne(known, term));
    });
    return [...found.filter((entry) => named(entry, terms)), ...found.filter((entry) => !named(entry, terms))];
  };
}
