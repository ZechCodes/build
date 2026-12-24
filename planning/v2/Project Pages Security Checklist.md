# Project pages security checklist

Scope: pages and assets agents publish to a project (#410). A page is code from
an agent, and an asset is bytes from an agent; neither is trusted. An agent
already runs as the user on their machine, so what is defended here is the
signed-in app, the user's other projects and their decisions.

Bridge tests are in `bridge/src/project_library/tests.rs`,
`bridge/src/app/tests/project_library.rs` and `bridge/src/mcp/library_tools.rs`.
App tests are in `spa/test/projectPages/` and
`spa/test/browser/projectPages.test.js`.

| Control | Evidence |
| --- | --- |
| A page has no network, storage, cookies, popups, navigation or access to the app's document. | Chromium: `gives a page no network, no storage and no way into the app`; `runs the page with scripts and nothing else allowed`. |
| Only the page in its own frame is answered, once, on the version it declares. | `listens to no other window, origin, version or second hello`. |
| A page reaches named methods only; there is no way through to RPC. | `has no method %s`. |
| A page is told no hashes, agent ids or task ids. | `lists assets, last changed first, without the ids and hashes the app keeps`. |
| A page names only assets its own project lists. | `refuses %s of what the project does not list`. |
| Opening, downloading, leaving for a task and starting a request need the reader's press on the page. The press that opened it, a press on the app, a focus the page took, keys typed into that focus, also after the app gave it back, and events it made do not count. | `does %s only on the reader's press`, `counts no key while the page holds a focus it took`, `hears of presses from its page alone, on the first line it is given`; Chromium: `gives a page no network, no storage and no way into the app`, `lets a page opened by %s do nothing, however long it keeps trying`, `counts no press elsewhere in the app, nor the keys of a reader whose focus the page took`, `counts no key where a menu of the app gave back a focus the page took`, `takes no key held since before it reached the page`. |
| A page files nothing. It opens a draft the reader edits and sends. | `files nothing until the reader does, then goes to the task`. |
| A request does not replace words the reader already typed. | `keeps the ordinary New task draft and each other request's draft as they were`. |
| An asset's name cannot add lines or markup to a request. | `lets no asset name add lines or markup to the reference`. |
| Values given to a page cannot become markup in it. | `puts the API before the page's own code, with nothing in the values read as markup`. |
| The project comes from the caller's session; a tool call cannot name another. | `a_call_carries_its_arguments_and_never_a_project`, `an_asset_names_only_a_task_of_its_own_project`. |
| Reads reach only what the catalog names. | `only_what_the_catalog_names_is_read`. |
| Links are not followed into the library. | `a_link_is_never_followed_into_the_library`. |
| Pages and reads are bounded. | `a_project_holds_a_limited_number_of_pages`, `an_asset_is_read_in_pieces`, `a_page_that_is_not_well_formed_is_refused_with_the_reason`. |
| Removing or replacing a page cannot remove an asset version. | `removing_a_page_leaves_every_asset_version`, `the_first_asset_brings_the_assets_page_and_removing_it_keeps_the_versions`. |
| A removed page's document is never shown for the page that took its id. | `a_page_published_again_after_its_removal_takes_a_version_never_used`; Chromium: `shows the page now published under an id, not the removed one it still holds`. |
| A damaged or newer catalog is not overwritten. | `a_damaged_or_newer_catalog_is_never_overwritten`. |
| Deleting a project removes its library and no other. | `deleting_the_project_removes_its_library_and_no_other`. |
