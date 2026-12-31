# Project pages security checklist

Trust a page to edit project files just as you trust the agent in the
chat beside it (#721). Keep its code in Git under `.build-pages/<id>/`.
One press on **View code** shows what it runs. The page can autosave
without a prompt, an approved file list or a press. The bridge still
confines files to one source and checks revisions. Assets remain untrusted
bytes. The isolated frame protects the signed-in app, other projects and
the reader's decisions about assets and requests.

Bridge tests are in `bridge/src/project_library/tests.rs`,
`bridge/src/app/tests/project_library.rs` and `bridge/src/mcp/library_tools.rs`.
App tests are in `spa/test/projectPages/`,
`spa/test/browser/projectPages.test.js`, `spa/test/browser/pageFiles.test.js`,
`spa/test/browser/jsonEditorPreview.test.js` and
`spa/test/browser/htmlPreviewCsp.test.js`.

**Score 100/100** for the controls below. The #721 review records the
focused runs and screenshots. The original #410 evidence is at `165c324ea`.

| Control | Evidence |
| --- | --- |
| A page has no network, storage, cookies, popups, navigation or access to the app's document. | Chromium: `gives a page no network, no storage and no way into the app`; `runs the page with scripts and nothing else allowed`; `blocks nested WebRTC packets and leaves the app page usable`. |
| Only the page in its own frame is answered, once, on the version it declares. | `listens to no other window, origin, version or second hello`. |
| A page reaches named methods only; there is no way through to RPC. | `has no method %s`. |
| The page can read and save without a press. Only the app selects a source. A missing workspace falls back to the project. | `lets a page edit its own files without a press or any caller-supplied scope`, `uses the publishing workspace and falls back only when it has gone`, `editor_uses_the_publishing_workspace_and_refuses_a_stale_save`. |
| Creation cannot replace a file. Stale edits surface the current contents and leave the other edit intact. | `creates exclusively and compares against the new empty file`, `carries the current contents of a conflicting save across the port`, Chromium `edits the workspace JSON through a page`. |
| The frame cannot hide the app's View code control. Published code stays visible even after edits or removal. | `shows drift and lets the reader switch between the current file and the published copy`, `falls back to the cached, read-only files if the folder is gone`, `editor_remembers_its_project_source_and_published_code`. |
| The asset list omits hashes, agent ids and task ids. | `lists assets, last changed first, without the ids and hashes the app keeps`. |
| A page names only assets its own project lists. | `refuses %s of what the project does not list`. |
| Opening, downloading, leaving for a task and starting a request need the reader's press on the page. The press that opened it, a press on the app, a focus the page took, keys typed into that focus, also after the app gave it back, and events it made do not count. | `does %s only on the reader's press`, `counts no key while the page holds a focus it took`, `hears of presses from its page alone, on the first line it is given`; Chromium: `gives a page no network, no storage and no way into the app`, `lets a page opened by %s do nothing, however long it keeps trying`, `counts no press elsewhere in the app, nor the keys of a reader whose focus the page took`, `counts no key where a menu of the app gave back a focus the page took`, `takes no key held since before it reached the page`. |
| A page cannot file a task. It opens a draft the reader edits and sends. | `files nothing until the reader does, then goes to the task`. |
| A request does not replace words the reader already typed. | `keeps the ordinary New task draft and each other request's draft as they were`. |
| An asset's name cannot add lines or markup to a request. | `lets no asset name add lines or markup to the reference`. |
| Build escapes values injected into the page runtime. | `puts the API before the page's own code, with nothing in the values read as markup`. |
| The project comes from the caller's session; a tool call cannot name another. | `a_call_carries_its_arguments_and_never_a_project`, `an_asset_names_only_a_task_of_its_own_project`. |
| Library reads reach only what the catalog names. HTTPS full reads and ranges use the authenticated Opening and the current project, asset and exact version. | `only_what_the_catalog_names_is_read`, `asset_stream_http_reads_only_a_projects_exact_catalogued_version`, `asset_stream_http_library_stalls_leave_board_reads_free_and_stop_on_revocation`. |
| Library previews keep HTML and SVG inert. A replaced connection, evicted catalog entry or closed viewer ends its active read. | Chromium `bounds text previews, reuses them from the cache, and leaves active assets inert`, `ends an active read after %s without caching its result`, `cancels the reader when a lightbox closes and surfaces a refused stream without paging`, `refuses a seek from a library video after its first frame and lets a new open use the replacement`, `handles a pending video range when %s occurs after the first frame`. |
| A file an agent publishes, and each file of a page folder, is refused when it is itself a link. A link higher up in the path the agent gave is followed: the agent runs as the user and can already read what is there. | `a_link_is_never_followed_into_the_library`, `a_page_folder_that_links_to_a_file_is_refused`. |
| Inside the library, a link is never followed to read, save or delete. A project whose library folder is itself a link is not deleted until the link is removed. Build's own state folder may be a link, because people move it to another disk. | `reading_follows_no_link`, `a_linked_page_leaves_the_others_readable`, `a_library_whose_own_folder_is_behind_a_link_works`, `saving_changes_nothing_outside_the_library`, `removing_a_page_changes_nothing_outside_the_library`, `deleting_the_project_follows_no_link_out_of_its_library`, `a_project_whose_library_folder_is_a_link_is_not_deleted`. |
| Pages and reads are bounded. | `a_project_holds_a_limited_number_of_pages`, `a_project_holds_a_limited_number_of_asset_versions`, `a_page_lists_a_limited_number_of_files`, `one_read_answers_at_most_a_chunk_and_the_rest_by_offset`, `an_asset_is_read_in_pieces`, `a_page_that_is_not_well_formed_is_refused_with_the_reason`. |
| Removing or replacing a page cannot remove an asset version. | `removing_a_page_leaves_every_asset_version`, `replacing_a_page_leaves_every_asset_version`, `the_first_asset_brings_the_assets_page_and_removing_it_keeps_the_versions`. |
| A removed page's document is never shown for the page that took its id. | `a_page_published_again_after_its_removal_takes_a_version_never_used`; Chromium: `shows the page now published under an id, not the removed one it still holds`. |
| A damaged or newer catalog is not overwritten. | `a_damaged_or_newer_catalog_is_never_overwritten`. |
| Deleting a project removes its library and no other. | `deleting_the_project_removes_its_library_and_no_other`. |
