// The app's icon set: lucide (ISC), imported as raw SVG at build time. No
// runtime icon library, no icon font, nothing fetched — each icon is a string
// the bundler inlines, so only the icons named here ship.
//
// Views import from HERE, never from lucide-static, so swapping the pack or
// resizing the set is one file's work.
//
// Every icon carries stroke="currentColor", so it takes the colour of whatever
// it sits in. Each is a build-time constant and never user data — which is what
// lets the tab shell inline one as markup.
//
// SIZE IT FROM CSS, at every call site. The pack's SVGs carry an intrinsic
// 24x24, which is twice the font of a mini button — an unsized icon does not
// merely look large, it makes its button taller than everything beside it. Each
// place that renders one states its size once, near the rule that styles the
// control it sits in.

// Keep whitespace between SVG shapes out of text selections.
export const bareIcon = (icon) => icon.replace(/<!--[\s\S]*?-->/g, "").replace(/>\s+</g, "><").trim();

// ---- Things. One icon each, named for the thing and not for the glyph, and the
// same one wherever the app lists it, opens it or creates it (core/newIcon.js
// adds the plus). test/thingIcons.test.js keeps a surface from picking its own.
// A provider's logo and a task's status mark say who runs it and how far it has
// got, so they are not in this list.
// The Inbox grouping toggle calls the same glyph ICON_FOLDERS.
export { default as ICON_PROJECT, default as ICON_FOLDERS } from "lucide-static/icons/folders.svg?raw";
export { default as ICON_WORKSPACE } from "lucide-static/icons/monitor.svg?raw";
export { default as ICON_AGENT } from "lucide-static/icons/bot.svg?raw";
export { default as ICON_TASK } from "lucide-static/icons/square-check.svg?raw";
export { default as ICON_REVIEW } from "lucide-static/icons/git-pull-request.svg?raw";
export { default as ICON_CHAT } from "lucide-static/icons/message-circle.svg?raw";
export { default as ICON_COMMENT } from "lucide-static/icons/message-square.svg?raw";
export { default as ICON_TERMINAL } from "lucide-static/icons/terminal.svg?raw";
// A Git branch itself, never the workspace that has one checked out.
export { default as ICON_BRANCH } from "lucide-static/icons/git-branch.svg?raw";
export { default as ICON_FOLDER } from "lucide-static/icons/folder.svg?raw";
// A folder that is a Git repository.
export { default as ICON_REPOSITORY } from "lucide-static/icons/folder-git-2.svg?raw";
export { default as ICON_FILE } from "lucide-static/icons/file.svg?raw";
// A project page that names no icon of its own.
export { default as ICON_PAGE } from "lucide-static/icons/app-window.svg?raw";
// A secret. The padlock is for what is locked or private.
export { default as ICON_SECRET } from "lucide-static/icons/key-round.svg?raw";
export { default as ICON_INBOX } from "lucide-static/icons/inbox.svg?raw";
export { default as ICON_DEFAULT_SPACE } from "lucide-static/icons/house.svg?raw";
export { default as ICON_SPACE } from "lucide-static/icons/layers.svg?raw";

// ---- Everything else: verbs, states and file kinds, named for the glyph.
export { default as ICON_SEARCH } from "lucide-static/icons/search.svg?raw";
export { default as ICON_SMILE } from "lucide-static/icons/smile.svg?raw";
export { default as ICON_ELLIPSIS } from "lucide-static/icons/ellipsis.svg?raw";
export { default as ICON_PAPERCLIP } from "lucide-static/icons/paperclip.svg?raw";
export { default as ICON_PENCIL } from "lucide-static/icons/pencil.svg?raw";
export { default as ICON_COPY } from "lucide-static/icons/copy.svg?raw";
export { default as ICON_WRAP_TEXT } from "lucide-static/icons/wrap-text.svg?raw";
export { default as ICON_REPLY } from "lucide-static/icons/reply.svg?raw";
export { default as ICON_PLAY } from "lucide-static/icons/play.svg?raw";
export { default as ICON_VOLUME } from "lucide-static/icons/volume-2.svg?raw";
export { default as ICON_VOLUME_MUTED } from "lucide-static/icons/volume-x.svg?raw";
export { default as ICON_REPEAT } from "lucide-static/icons/repeat.svg?raw";
export { default as ICON_FULLSCREEN } from "lucide-static/icons/maximize.svg?raw";
export { default as ICON_EXIT_FULLSCREEN } from "lucide-static/icons/minimize.svg?raw";
export { default as ICON_X } from "lucide-static/icons/x.svg?raw";
export { default as ICON_SQUARE } from "lucide-static/icons/square.svg?raw";
// A done task's status mark. A task itself is ICON_TASK.
export { default as ICON_SQUARE_CHECK } from "lucide-static/icons/square-check.svg?raw";
export { default as ICON_SQUARE_SLASH } from "lucide-static/icons/square-slash.svg?raw";
export { default as ICON_PLUS } from "lucide-static/icons/plus.svg?raw";
export { default as ICON_TRIANGLE_ALERT } from "lucide-static/icons/triangle-alert.svg?raw";
export { default as ICON_CLOCK } from "lucide-static/icons/clock.svg?raw";
// An angled tack marks a conversation. The upright pin docks a panel.
export { default as ICON_INBOX_PIN } from "../assets/inbox-pin.svg?raw";
export { default as ICON_PIN } from "lucide-static/icons/pin.svg?raw";
export { default as ICON_CHEVRON_DOWN } from "lucide-static/icons/chevron-down.svg?raw";
export { default as ICON_CPU } from "lucide-static/icons/cpu.svg?raw";
export { default as ICON_MEMORY } from "lucide-static/icons/memory-stick.svg?raw";
export { default as ICON_DRIVE } from "lucide-static/icons/hard-drive.svg?raw";
export { default as ICON_SETTINGS } from "lucide-static/icons/settings.svg?raw";
export { default as ICON_MANAGE_WORKSPACES } from "lucide-static/icons/monitor-cog.svg?raw";
export { default as ICON_WIFI_OFF } from "lucide-static/icons/wifi-off.svg?raw";
export { default as ICON_HOURGLASS } from "lucide-static/icons/hourglass.svg?raw";
export { default as ICON_BELL } from "lucide-static/icons/bell.svg?raw";
// Lucide has no bell with an exclamation mark, so this is its bell left open,
// with one for a clapper. The mark is heavier than the bell to read at 14px.
export { default as ICON_BELL_ALERT } from "../assets/bell-alert.svg?raw";
export { default as ICON_BELL_OFF } from "lucide-static/icons/bell-off.svg?raw";
// The rows of a task's progress (core/trackerTaskProgressRender.js): what stops
// it, and what waits past it. Lucide has no checkered flag, so this one is ours,
// with squares large enough to tell apart at 14px.
export { default as ICON_STOP_SIGN } from "lucide-static/icons/octagon-minus.svg?raw";
export { default as ICON_FLAG_CHECKERED } from "../assets/flag-checkered.svg?raw";
export { default as ICON_EYE } from "lucide-static/icons/eye.svg?raw";
export { default as ICON_EYE_OFF } from "lucide-static/icons/eye-off.svg?raw";
export { default as ICON_USER } from "lucide-static/icons/user.svg?raw";
export { default as ICON_LOCK_OPEN } from "lucide-static/icons/lock-open.svg?raw";
export { default as ICON_LOCK } from "lucide-static/icons/lock.svg?raw";
export { default as ICON_CHEVRON_RIGHT } from "lucide-static/icons/chevron-right.svg?raw";
export { default as ICON_CHEVRON_LEFT } from "lucide-static/icons/chevron-left.svg?raw";
export { default as ICON_EXTERNAL_LINK } from "lucide-static/icons/external-link.svg?raw";
export { default as ICON_AT_SIGN } from "lucide-static/icons/at-sign.svg?raw";
export { default as ICON_CHECK } from "lucide-static/icons/check.svg?raw";
// From a narrowed view out to the project's whole one (#117): the
// workspace Tasks tab wears it.
export { default as ICON_SCOPE_OUT } from "lucide-static/icons/arrow-up-right.svg?raw";
// To something further up or down the list on screen: the Inbox's jump (#541),
// and from an alert to the message it stands below (#538).
export { default as ICON_ARROW_UP } from "lucide-static/icons/arrow-up.svg?raw";
export { default as ICON_ARROW_DOWN } from "lucide-static/icons/arrow-down.svg?raw";
export { default as ICON_REFRESH } from "lucide-static/icons/refresh-cw.svg?raw";
export { default as ICON_HISTORY } from "lucide-static/icons/history.svg?raw";
export { default as ICON_GIT_MERGE } from "lucide-static/icons/git-merge.svg?raw";
export { default as ICON_GIT_GRAPH } from "lucide-static/icons/git-graph.svg?raw";
export { default as ICON_UPLOAD } from "lucide-static/icons/upload.svg?raw";
export { default as ICON_FOLDER_PLUS } from "lucide-static/icons/folder-plus.svg?raw";
export { default as ICON_ZOOM_IN } from "lucide-static/icons/zoom-in.svg?raw";
export { default as ICON_ZOOM_OUT } from "lucide-static/icons/zoom-out.svg?raw";
export { default as ICON_FILE_TEXT } from "lucide-static/icons/file-text.svg?raw";
export { default as ICON_FILE_CODE } from "lucide-static/icons/file-code.svg?raw";
export { default as ICON_FILE_IMAGE } from "lucide-static/icons/file-image.svg?raw";
export { default as ICON_FILE_ARCHIVE } from "lucide-static/icons/file-archive.svg?raw";
export { default as ICON_FILE_AUDIO } from "lucide-static/icons/file-audio.svg?raw";
export { default as ICON_FILE_VIDEO } from "lucide-static/icons/file-video.svg?raw";
export { default as ICON_FILE_SPREADSHEET } from "lucide-static/icons/file-spreadsheet.svg?raw";
export { default as ICON_PANEL_LEFT_CLOSE } from "lucide-static/icons/panel-left-close.svg?raw";
export { default as ICON_PANEL_LEFT_OPEN } from "lucide-static/icons/panel-left-open.svg?raw";
export { default as ICON_LINK } from "lucide-static/icons/link-2.svg?raw";
export { default as ICON_LINK_OFF } from "lucide-static/icons/link-2-off.svg?raw";
export { default as ICON_SEND } from "lucide-static/icons/send.svg?raw";
export { default as ICON_COLUMNS } from "lucide-static/icons/columns-2.svg?raw";
export { default as ICON_MIC } from "lucide-static/icons/mic.svg?raw";
export { default as ICON_WORKFLOW } from "lucide-static/icons/workflow.svg?raw";
export { default as ICON_LIST_TREE } from "lucide-static/icons/list-tree.svg?raw";
export { default as ICON_LIST_CHECKS } from "lucide-static/icons/list-checks.svg?raw";
export { default as ICON_PAUSE } from "lucide-static/icons/pause.svg?raw";
export { default as ICON_DOWNLOAD } from "lucide-static/icons/download.svg?raw";
export { default as ICON_TRASH_2 } from "lucide-static/icons/trash-2.svg?raw";
export { default as ICON_IMAGE } from "lucide-static/icons/image.svg?raw";
export { default as ICON_IMAGES } from "lucide-static/icons/images.svg?raw";
export { default as ICON_CALENDAR } from "lucide-static/icons/calendar.svg?raw";
export { default as ICON_CHART } from "lucide-static/icons/chart-column.svg?raw";
export { default as ICON_LIST } from "lucide-static/icons/list.svg?raw";
export { default as ICON_BOOK } from "lucide-static/icons/book-open.svg?raw";
/* What an agent did, one glyph a kind (core/activityIcons.js). */
export { default as ICON_BRAIN } from "lucide-static/icons/brain.svg?raw";
export { default as ICON_WRENCH } from "lucide-static/icons/wrench.svg?raw";
export { default as ICON_GIT_COMMIT } from "lucide-static/icons/git-commit-horizontal.svg?raw";
export { default as ICON_ARCHIVE } from "lucide-static/icons/archive.svg?raw";
export { default as ICON_WEBHOOK } from "lucide-static/icons/webhook.svg?raw";
export { default as ICON_FOLD_VERTICAL } from "lucide-static/icons/fold-vertical.svg?raw";
export { default as ICON_INFO } from "lucide-static/icons/info.svg?raw";
