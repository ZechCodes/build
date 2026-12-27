function sectionRows(profile, standard, section) {
  const { key, identity } = section;
  if (!standard || !["tools", "notes"].includes(key)) {
    return profile[key].map((entry, index) => ({ entry, id: identity ? entry[identity] : index }));
  }
  const local = new Map(profile[key].map(entry => [entry[identity], entry]));
  return standard[key].map(original => {
    const id = original[identity];
    const entry = local.get(id);
    return { entry: entry ?? original, id, original, inherited: !entry };
  });
}

function rowTitle(section, { entry, id }) {
  if (section.key === "examples") return `Example ${id + 1}`;
  if (section.key === "tools") return entry.name;
  return entry.title || (section.key === "prompt" ? "Start" : id);
}

function fieldLabel(section, title, field) {
  if (field === "title") return `${title} title`;
  if (field === "description") return `${title} description`;
  if (section.key === "examples") return `${title} · ${field === "user" ? "User" : "Agent"}`;
  return title;
}

function hintFor(key, before, after) {
  if (JSON.parse(key)[0] !== "notes" || !before) return "";
  const words = value => new Set(value.match(/\{[\w]+\}/g) || []);
  const present = words(after);
  const missing = [...words(before)].filter(word => !present.has(word));
  return missing.length ? `Missing from this note: ${missing.join(", ")}. Voice may need these words.` : "";
}

function buildField(doc, key, label, initial, multiline = true) {
  const id = `field-${drawnFields.length}`;
  const group = node("div", undefined, "field");
  const caption = node("label", label);
  caption.htmlFor = id;
  const input = node(multiline ? "textarea" : "input");
  input.id = id;
  if (multiline) input.rows = 2;
  input.value = initial;
  input.readOnly = doc.id === STANDARD;
  const warning = node("p", "", "field-warning");
  warning.id = id + "-warning";
  warning.setAttribute("role", "status");
  input.setAttribute("aria-describedby", warning.id);
  group.append(caption, input, warning);
  const field = { key, input, caption, warning, label };
  drawnFields.push(field);
  if (!input.readOnly) addComparison(doc, field, group);
  function edit() {
    const original = fieldOf(standardDoc()?.value, key)?.entry;
    const inherited = fieldOf(doc.value, key) ? undefined : original;
    selections.set(currentAgent().id, doc.id);
    doc.edit(key, input.value, { inherited });
    fitField(input);
  }
  input.addEventListener("input", event => { if (!event.isComposing) edit(); });
  input.addEventListener("compositionend", edit);
  return group;
}

function addComparison(doc, field, group) {
  const line = node("div", undefined, "comparison-actions");
  field.marker = node("span", undefined, "field-marker");
  field.show = node("button", "Show Standard’s text", "quiet");
  field.reset = node("button", "Reset to Standard", "quiet");
  field.standard = node("pre", undefined, "standard-text");
  field.standard.id = field.input.id + "-standard";
  field.standard.hidden = true;
  field.show.setAttribute("aria-controls", field.standard.id);
  field.show.setAttribute("aria-expanded", "false");
  field.show.addEventListener("click", () => {
    field.standard.hidden = !field.standard.hidden;
    field.show.textContent = field.standard.hidden ? "Show Standard’s text" : "Hide Standard’s text";
    field.show.setAttribute("aria-expanded", String(!field.standard.hidden));
  });
  field.reset.addEventListener("click", () => {
    const value = fieldValue(standardDoc()?.value, field.key);
    field.input.value = value;
    field.input.focus({ preventScroll: true });
    doc.edit(field.key, value);
    fitField(field.input);
  });
  line.append(field.marker, field.show, field.reset);
  group.append(line, field.standard);
}

function fitField(input) {
  if (input.tagName !== "TEXTAREA" || CSS.supports("field-sizing", "content")) return;
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight + input.offsetHeight - input.clientHeight}px`;
}

function buildSection(doc, section, rows) {
  const panel = node("section", undefined, "editor-section");
  panel.id = section.key;
  const heading = node("h2", section.title);
  panel.append(heading);
  if (section.key === "notes") panel.append(node("p", "Voice adds the square brackets when it uses a note.", "section-detail"));
  if (!rows.length) panel.append(node("p", `No ${section.key} in this profile.`, "section-detail"));
  for (const item of rows) {
    const card = node("div", undefined, "editor-row");
    const title = rowTitle(section, item);
    if (section.key === "tools") {
      const args = item.original?.arguments ?? item.entry.arguments;
      card.append(node("code", `${title}(${args})`, "signature"));
    }
    if (section.key === "examples") card.append(node("h3", title));
    for (const key of section.fields) {
      const field = fieldKey(section.key, item.id, key);
      card.append(buildField(doc, field, fieldLabel(section, title, key), item.entry[key], key !== "title"));
    }
    panel.append(card);
  }
  return panel;
}

function paintFields(doc) {
  const profile = doc?.value;
  const valid = profile && !profile.deleted;
  const standard = standardDoc()?.value;
  const rows = valid ? sections.map(section => sectionRows(profile, standard, section)) : [];
  const shape = JSON.stringify(rows.map(group => group.map(row => row.id)));
  if (renderedDoc !== doc || (shape !== renderedShape && canRefresh(doc))) {
    renderedDoc = doc;
    renderedShape = shape;
    drawnFields = [];
    const children = valid ? [
      buildField(doc, fieldKey("", "", "about"), "Profile description", profile.about),
      ...sections.map((section, index) => buildSection(doc, section, rows[index])),
    ] : [];
    $("fields").replaceChildren(...children);
  }
  for (const field of drawnFields) updateField(profile, standard, field);
}

function updateField(profile, standard, field) {
  const { input, key, warning } = field;
  const local = fieldValue(profile, key);
  const baseline = fieldValue(standard, key);
  const value = local ?? baseline ?? "";
  if (input !== document.activeElement && input.value !== value.replaceAll("\r\n", "\n")) input.value = value;
  updateFieldLabel(profile, standard, field);
  const hint = hintFor(key, baseline, value);
  if (warning.textContent !== hint) warning.textContent = hint;
  fitField(input);
  if (field.marker) updateComparison(field, Boolean(standard), local, baseline);
}

function updateFieldLabel(profile, standard, field) {
  const [section, id, property] = JSON.parse(field.key);
  if (section !== "prompt" && section !== "notes") return;
  const lookup = data => data?.[section].find(item => item.id === id);
  const entry = lookup(profile) || lookup(standard);
  if (!entry) return;
  const descriptor = sections.find(item => item.key === section);
  field.label = fieldLabel(descriptor, rowTitle(descriptor, { entry, id }), property);
  if (property === "title") field.input.placeholder = section === "prompt" ? "Start" : id;
  if (field.caption.textContent !== field.label) field.caption.textContent = field.label;
}

function updateComparison(field, hasStandard, local, baseline) {
  const inherited = local === undefined && baseline !== undefined;
  field.changed = local !== undefined && baseline !== local && hasStandard;
  field.marker.textContent = inherited ? "From Standard" : field.changed ? "Changed" : "";
  field.show.hidden = field.reset.hidden = baseline === undefined || !field.changed;
  if (field.show.hidden) closeComparison(field);
  setNodeText(field.standard, baseline ?? "");
  field.input.closest(".field").classList.toggle("changed", field.changed);
}

function setNodeText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function closeComparison(field) {
  field.standard.hidden = true;
  field.show.textContent = "Show Standard’s text";
  field.show.setAttribute("aria-expanded", "false");
}

function paintComparison(doc) {
  $("changes").hidden = !doc?.value || doc.id === STANDARD;
  if ($("changes").hidden) return;
  const changed = drawnFields.filter(field => field.changed);
  const standard = standardDoc()?.state.value;
  const status = changed.length ? `${changed.length} ${changed.length === 1 ? "field" : "fields"} changed` : "No changes";
  text("change-summary", standard ? status : "Standard is unavailable for comparison.");
  const signature = JSON.stringify(changed.map(({ input, label }) => [input.id, label]));
  if ($("change-list").dataset.entries === signature) return;
  $("change-list").dataset.entries = signature;
  $("change-list").replaceChildren(...changed.map(({ input, label }) => {
    const li = node("li");
    const link = node("a", label);
    link.href = "#" + input.id;
    link.addEventListener("click", event => {
      event.preventDefault();
      input.focus();
    });
    li.append(link);
    return li;
  }));
}

function paintConflict(doc) {
  $("conflict").hidden = !doc.conflict;
  if (!doc.conflict) return;
  const current = doc.conflict.value;
  const comparable = current && !current.deleted;
  const detail = "Your edits are still here. Choose which text to keep.";
  text("conflict-detail", doc.resolveError?.message || detail);
  $("keep").disabled = doc.resolving || (!comparable && !doc.conflict.error);
  $("reload").disabled = doc.resolving;
  $("conflict-compare").hidden = !comparable;
  if (!comparable) return;
  const entries = drawnFields.filter(field => doc.pending.has(field.key));
  const values = entries.map(field => [field.label, fieldValue(current, field.key) ?? "Field is missing"]);
  const signature = JSON.stringify(values);
  if ($("conflict-values").dataset.entries === signature) return;
  $("conflict-values").dataset.entries = signature;
  $("conflict-values").replaceChildren(...values.flatMap(([label, value]) => [node("dt", label), node("dd", value)]));
}
