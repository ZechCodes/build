// Run from any directory: node --test scripts/http-resource-coverage.test.mjs
// This scans consumers independently of the Rust registry: intersecting the
// two would silently discard legacy calls and newly introduced methods.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = new URL("../", import.meta.url);
const methodShape = /^(?:ping|[a-z][\w]*(?:\.[A-Za-z][\w]*)+)$/;

// Each audited event or capability lookup below pins its entire statement.
const eventTypesFingerprint = ["eb6986c4", "fb511ddf", "c30616e0", "16b8fa2e", "3dd4414c", "afc2453c", "4522de5b", "e321df4c"].join("");
// #949 adds the mapped agent.rename method beside projectWorkerSurfaces.
const baseCapabilitiesFingerprint = ["12b6d95d", "e3f1107e", "6752101c", "1f954d29", "71f90ab8", "e8e2d545", "b444a259", "b5217770"].join("");

// Audited metadata occurrences: [literal, readable use context, statement
// fingerprint]. Exemptions apply to a particular occurrence with a finite
// count, never every same-valued string in a file or namespace. Changed uses
// must be reviewed, and direct RPC arguments always remain consumers.
// #410, #721: what a sandboxed page may ask the app, over its own port. None is a bridge method.
const PAGE_METHODS = ["3ad298fd", "0f605ce4", "ab1b56a1", "59ca8334", "33f93828", "eb4fcf5b", "2f4aa08d", "ce61baec"].join("");
const metadataUses = {
  // #2240 negotiates the application event binding in the WSS handshake and RTC greeting.
  "core/httpApplicationSocket.js": [
    ["build.events.v2", 'const APPLICATION_PROTOCOL = ["build.events.v2"] ; const MAX_QUEUED_BYTES', "dcaeebbdc6e659e936d6f02540cdef188e89c17435be35584c2d2118c4f910b6"],
  ],
  "core/session.js": [
    ["v2.events", ', application_events : ["v2.events"] , changed_data :', "df7e1b07fa2d32d915048db41e8c4a8908b9009c5be2018ae01d68613f645d02"],
  ],
  // #1049: local worker query or AES-GCM context label.
  "core/spacesCrypto.js": [
    ["build.spaces.v1","stringify ( [ [\"build.spaces.v1\"] , account ,",["76982f17", "02ebd641", "89a4ef4b", "0e0e9809", "10fd80a5", "f6d7d4cb", "5aa090c8", "03a89a96"].join("")],
  ],
  // #1049: local worker query or AES-GCM context label.
  "core/spaces.js": [
    ["build.spaces.query","?. type === [\"build.spaces.query\"] ) event .",["4a56a6d2", "095a190f", "e080fc8d", "6cacca77", "aa27102d", "c9c07a71", "2f8aaabb", "a57aaa33"].join("")],
  ],
  // #965: Vite's Mermaid chunk name, used only to locate the same-origin retry.
  "core/mermaidRenderer.js": [
    ["mermaid.core",'= defineChunk ( ["mermaid.core"] , ( )',"82b5f48f117a87fd0f02246458fa0e6e0dd913c5a6683d2d6f5e04160251fbca"],
  ],
  // #746 local MessageChannel handoff to the download worker.
  "core/streamDownload.js": [
    ["build.download","{ type : [\"build.download\"] , name ,",["661d3d92","ed5544b4","0e122712","892824ef","0bb6f18d","984d6436","c92eed22","36a9d966"].join("")],
  ],
  // #2060: check current advertised catalog support at both SPA admission boundaries.
  "core/dynamicModelCatalog.js": [
    ["models.dynamicCatalog","const DYNAMIC_CATALOG_CAPABILITY = [\"models.dynamicCatalog\"] ; export const","14b40b94b14b90987d1cf463cec813bee517c0544a54f72b2579451c015046a8"],
  ],
  // #689: the feature capability beside the four actual RPC methods.
  "core/transcriptionSettings.js": [
    ["transcription.live","LIVE_TRANSCRIPTION = [ [\"transcription.live\"] , \"transcription.live_start\" ,","41a571bee1e5f1417ff2c963f8784b7076bf4831f171afbac844a26870427535"],
  ],
  // #1888, #1890, #1893, #1941, #1969, #2002, #2087 and #2129: Voice greeting capabilities and WebSocket subprotocol.
  "core/voiceAgent/descriptor.js": [
    ["voice.duplex.v1","const VOICE_CAPABILITY = [\"voice.duplex.v1\"] ; export const","830139f28786edd802093fb569c87124b86af46753870b76c82e051cd8047b78"],
    ["voice.tools.v1","const VOICE_TOOLS_CAPABILITY = [\"voice.tools.v1\"] ; export const","c8d680f2ee4dc55baa9c054d7f0b26dd52cea564d2777f7a28d250fe77dba697"],
    ["voice.announcements.v1","const VOICE_ANNOUNCEMENTS_CAPABILITY = [\"voice.announcements.v1\"] ; export const","b8e5409a609503fa33b98443cbed3595dc0b935636373bc6cad53ab5a2a64b25"],
    ["voice.context.v1","const VOICE_CONTEXT_CAPABILITY = [\"voice.context.v1\"] ; export const","8891c22ad89db4a1c6c63456e610ca058f8c47c89e6a0e433f1102093d5cbaad"],
    ["voice.notices.v1","const VOICE_NOTICES_CAPABILITY = [\"voice.notices.v1\"] ; export const","3e3d13fb2864b8f2f100579c39ffc11798f8512866b4c39e72646eb05a6d143c"],
    ["voice.clock.v1","const VOICE_CLOCK_CAPABILITY = [\"voice.clock.v1\"] ; export const","2dae47dfba386d7c6f5b2223be14c7a40d87991a4b3e46dc975ea04d2be71349"],
    ["voice.approvals.v1","const VOICE_APPROVALS_CAPABILITY = [\"voice.approvals.v1\"] ; export const","b0d2922cca52436f82929cddad538e12fea38dc34d01c2badb552cd5721fe898"],
    ["voice.service_options.v1","const VOICE_SERVICE_OPTIONS_CAPABILITY = [\"voice.service_options.v1\"] ; export const","f381991299b06f3bc23278bde49d4e0b480ff52ca760c61093bd4112cad09e78"],
    ["voice.services.list","const VOICE_SERVICES_LIST = [\"voice.services.list\"] ; export const","c41911a9e4f4ea6b234767e1de78ccc65409c661ccafe2a52bc1af60f1446d46"],
    ["voice.services.v1","const VOICE_SERVICES_CAPABILITY = [\"voice.services.v1\"] ; export const","f3c2a977d0ef2e29bd350e6f16de8a3bd8bc8cffcb085a9251c2e6af5e24c2b4"],
    ["voice.debug.v1","const VOICE_DEBUG_CAPABILITY = [\"voice.debug.v1\"] ; export const","4cc922fab97245b85be97713a8b2b090adf128a1c893cebee15ac872f85e924a"],
    ["build.voice.v1","const VOICE_PROTOCOL = [\"build.voice.v1\"] ; const OPTIONAL_CAPABILITIES","817203ce5fb21735e41cf4e3e6a6fff33435e9f218bd55d8cf67fda3410f69fb"],
  ],
  // #1888, #1891, #1893, #1941, #1968, #1969, #2002, #2082 and #2087:
  // Media, controls, notices, diagnostics, and Build v1 turn and loss frames use the verified Voice socket.
  "core/voiceAgent/wss.js": [
    ["input_audio_buffer.append","{ kind : [\"input_audio_buffer.append\"] , start ,","f9a9234c83e7bdcd5799ac959cb57ef98c4d0f791c6289b341c4854829c1e0e0"],
    ["playback.interrupt","{ kind : [\"playback.interrupt\"] , turn ,","bc5f6a48e0d18e3cc9c5d4b2d6cd848527dd239f75e95f7e6ef7d4fed2c21a3b"],
    ["playback.cut_ack","{ kind : [\"playback.cut_ack\"] , turn ,","4eed38e43d71ac7787650a8322afa0a377d5f50956a4b39c1d9f6a0c5fa4f8c7"],
    ["playback.cut_ack","{ kind : [\"playback.cut_ack\"] , turn ,","4eed38e43d71ac7787650a8322afa0a377d5f50956a4b39c1d9f6a0c5fa4f8c7"],
    ["response.output_audio.delta","receive = { [\"response.output_audio.delta\"] ( frame ,","177bd6f33127f6fcf0bc386a5a33e56609d3652990d85f3128be51d61146b0cb"],
    ["output_audio_buffer.cleared","; } , [\"output_audio_buffer.cleared\"] ( frame ,","d0389bd3030fdac17e593d9fd894b372f95fa49088998ad2addbd9b2346cfc3b"],
    ["build.resumed","; } , [\"build.resumed\"] ( frame )","c2cdb1402c11f69f2f91f09905711ab53cdbdb0b1b45af51f840553d55f1f91b"],
    ["build.speech_ignored","; } , [\"build.speech_ignored\"] ( frame )","f4218d89452022760167e39c97d3f4f27c4bef588e0db7b0326fb939900774da"],
    ["build.speech_resumed","; } , [\"build.speech_resumed\"] ( frame )","088a6f6e5b0cd71196f6d32e5faef5c59e1f9853c845cc88eae68178e201fa1d"],
    ["build.speech_missed","; } , [\"build.speech_missed\"] ( frame )","1650cd186e721635530d00ada4507c728de0db8ca5d2d5ce1c2530766d99577d"],
    ["build.clock","; } , [\"build.clock\"] ( frame ,","d9bb6dd2157b65fc6f38a8e84203f1163be018213e7f40b6e86def2a18841993"],
    ["build.clock","{ kind : [\"build.clock\"] , id :","553a19e91e3a92e2c33560f97e4eaaa380e288cb4df6be194778451eb99c315f"],
    ["build.input_gate","{ kind : [\"build.input_gate\"] , open ,","95d6ace57dcefd8b759aab1174f0f77853dcd35f412cdc247a48d6111e368135"],
    ["build.hold","{ kind : [\"build.hold\"] , held ,","1e9287dd955b9a77fd00f61bd31e5b02d3fa5d83b13e525c5a1af74346a4f1b8"],
    ["build.answer","{ kind : [\"build.answer\"] , id }","fe54627c82d225aa6317f25cc6dbde88d88d35e5405dbbdefd58484fa199e1d8"],
    ["conversation.item.create","{ kind : [\"conversation.item.create\"] , item :","3d306eb59b26f6881e4914b18e2e4c509eea67951c0f2a897234139fd676125d"],
    ["build.end_turn","{ kind : [\"build.end_turn\"] , call_id :","83bdbead5a889c30f31cfb09a7b031f1e55b8a552d749924b9c411e743da055c"],
    ["build.input_loss",". kind === [\"build.input_loss\"] ) { only","1a4362c6b96de2008cb20f054ff2e13c1e46e80c8bbd7eeabce58e6ce661f1f9"],
    ["session.created",". kind !== [\"session.created\"] ) badFrame (","82a634dfae39353c04915c3385d13f511aba07e48eb625b12e11bb48489988d4"],
    ["build.clock","{ kind : [\"build.clock\"] , id :","76d20fe96f067b95b5081945d2b09e12171556364d4117b660c8bb236ce0c501"],
    ["build.debug.client","{ kind : [\"build.debug.client\"] , version :","b44e2407ce0bc171091d3a0e7d9f0e45c85bd912246ffe04609ef8eb76010085"],
    ["build.notices","{ kind : [\"build.notices\"] } ) ;","2dff3c036171b48ad24d5b34221c7293a5cdbd9210c3b02151eb18f9bbe6b400"],
    ["build.context","{ kind : [\"build.context\"] , ... map","1f7cae07391ad786150a5050bd7e8897fc0a39ee742fbe4940228dd9fdb87009"],
    ["build.turn",". kind === [\"build.turn\"] || frame .","827ba8215f5a594f34fa480cab9ad45115624fe39c874642a7ba9426ddf23611"],
    ["build.input_loss",". kind === [\"build.input_loss\"] ) return receiveBuildEvent","827ba8215f5a594f34fa480cab9ad45115624fe39c874642a7ba9426ddf23611"],
    ["response.function_call_arguments.done",". kind === [\"response.function_call_arguments.done\"] && ( !","9ff01796494cb448c2848b05c7f950ff16f10f81c0741f7c4287df571cb74f20"],
  ],
  // #1890, #1976 and #2087: Call, permission and result events use the authorized Voice socket.
  "core/voiceAgent/toolFrames.js": [
    ["response.function_call_arguments.done","const callKind = [\"response.function_call_arguments.done\"] ; const retireKind","95dccf1ad46270d28e17f69eea385c99939c5f6ea338952d62d64ce53461a91a"],
    ["build.call_retired","const retireKind = [\"build.call_retired\"] ; const tooLongKind","e808098d982fb035bc977a06ca9be45dabbd2b3368a40291760cc957bd5b1c3e"],
    ["build.results_too_long","const tooLongKind = [\"build.results_too_long\"] ; const invalid","5b84610d5fe4e1b0729074c9cbc0e543ab452278aa4b4515d5375b574e0a992f"],
    ["build.approvals","{ kind : [\"build.approvals\"] , waiting :","31858cbcf807a5d2dc1feb0e144d02592a726cd815422baadb546a6b6b2f769e"],
    ["build.debug.permission","{ kind : [\"build.debug.permission\"] , call_id :","1a29923ed1cca8be51437620b75e7e2844346aa954187c37a2b253e283a4b291"],
    ["conversation.item.create","{ kind : [\"conversation.item.create\"] , item :","ff2ac68722f29b3b58590e2d4eeca1e0df663544f88ad469a9850d071a5ae945"],
  ],
  // #721: View code names the HTML file when there is no source list.
  "core/projectPages/toolbar.js": [
    ["index.html","{ path : [\"index.html\"] , text :","bdc6bdf7d3ce0aef825f43914129eaf0b0cbc01d776bc1baac5137549bcf5abb"],
  ],
  "core/projectPages/methods.js": [
    ["files.watch","( [ [ [\"files.watch\"] , ( {",PAGE_METHODS],
    ["files.read","] , [ [\"files.read\"] , ( {",PAGE_METHODS],
    ["files.write","] , [ [\"files.write\"] , ( {",PAGE_METHODS],
    ["files.list","] , [ [\"files.list\"] , ( {",PAGE_METHODS],
    ["assets.list","] , [ [\"assets.list\"] , ( )",PAGE_METHODS],
    ["assets.preview","] , [ [\"assets.preview\"] , onVersion (",PAGE_METHODS],
    ["assets.open","] , [ [\"assets.open\"] , onPress (",PAGE_METHODS],
    ["assets.download","] , [ [\"assets.download\"] , onPress (",PAGE_METHODS],
    ["assets.openTask","] , [ [\"assets.openTask\"] , onPress (",PAGE_METHODS],
    ["requests.open","] , [ [\"requests.open\"] , onPress (",PAGE_METHODS],
  ],
  "app.js": [
    ["build.deviceFilter","const DEVICE_FILTER_KEY = [\"build.deviceFilter\"] ; export function","ce4105673b2f83267b13e07a659c6113b27d2a2a76f323beaf02d57b56a00ec8"],
  ],
  "appState.js": [
    ["build.selectedDeviceId","const SELECTED_DEVICE_KEY = [\"build.selectedDeviceId\"] ; export const","c17d032d99ffa8569703a033a1038c5d6f4b28de7b87021f89e07d4e5ee1d69b"],
  ],
  "connection.js": [
    ["term.liveness","probePath ?. ( [\"term.liveness\"] ) ? ?","6f6d8fc799c003efcb54fa417a5368aeb8d2ac9f0d7132b5973749aa3d7e9230"],
  ],
  "core/agentDefaults.js": [
    ["build.agentDefaults","const AGENT_DEFAULTS_KEY = [\"build.agentDefaults\"] ; const NO_PREFERENCE","0948c02e682985320b70eb74656594986171f9c647c57de29ba950da34507beb"],
  ],
  "core/bridgeApi/v1/index.js": [
    // #1073 review: separate project/environment rename negotiation;
    // all occurrences remain finite capability metadata, not method producers.
    ["term.output","[ \"changes\" , [\"term.output\"] , \"term.reset\" ,",eventTypesFingerprint],
    ["term.reset",", \"term.output\" , [\"term.reset\"] , \"term.closed\" ,",eventTypesFingerprint],
    ["term.closed",", \"term.reset\" , [\"term.closed\"] , \"rtc.ice\" ,",eventTypesFingerprint],
    ["rtc.diagnostics",", \"rtc.ice\" , [\"rtc.diagnostics\"] , \"bridge.update_status\" ,",eventTypesFingerprint],
    ["models.changed",", \"bridge.update_status\" , [\"models.changed\"] , \"icons.changed\" ,",eventTypesFingerprint],
    ["icons.changed",", \"models.changed\" , [\"icons.changed\"] , \"project.space_changed\" ,",eventTypesFingerprint],
    ["project.space_changed",", \"icons.changed\" , [\"project.space_changed\"] , \"harnesses.changed\" ,",eventTypesFingerprint],
    ["harnesses.changed",", \"project.space_changed\" , [\"harnesses.changed\"] , \"compaction.changed\" ,",eventTypesFingerprint],
    ["compaction.changed",", \"harnesses.changed\" , [\"compaction.changed\"] , \"secrets.changed\" ,",eventTypesFingerprint],
    ["secrets.changed",", \"compaction.changed\" , [\"secrets.changed\"] , \"writes.confirmed\" ,",eventTypesFingerprint],
    ["writes.confirmed",", \"secrets.changed\" , [\"writes.confirmed\"] , \"writes.progress\" ,",eventTypesFingerprint],
    ["writes.progress",", \"writes.confirmed\" , [\"writes.progress\"] , \"bridge.restarting\" ,",eventTypesFingerprint],
    ["bridge.restarting",", \"writes.progress\" , [\"bridge.restarting\"] , \"webhooks.changed\" ,",eventTypesFingerprint],
    ["webhooks.changed",", \"bridge.restarting\" , [\"webhooks.changed\"] , \"project.library_changed\" ,",eventTypesFingerprint],
    ["project.library_changed",", \"webhooks.changed\" , [\"project.library_changed\"] , \"alerts.changed\" ,",eventTypesFingerprint],
    ["alerts.changed",", \"project.library_changed\" , [\"alerts.changed\"] , ] )",eventTypesFingerprint],
    // This capability selects the WSS carrier.
    ["term.websocket",". has ( [\"term.websocket\"] ) ; }","9b25792f01ce809172a3cef251b079f5646e96934ad29f1f3f54ebbd039e88f2"],
    ["secrets.attachments",". has ( [\"secrets.attachments\"] ) , sealedUpload","7bb78ae88368517d4112053e77e2808e7e821ab9ff080f53624ae97b42fa3e7e"],
    ["secrets.sealedUpload",". has ( [\"secrets.sealedUpload\"] ) , metadataEvents","7bb78ae88368517d4112053e77e2808e7e821ab9ff080f53624ae97b42fa3e7e"],
    // #1099: four finite secret feature lookups; these names never produce RPC methods.
    ["secrets.metadataEvents",". has ( [\"secrets.metadataEvents\"] ) , environmentScope","7bb78ae88368517d4112053e77e2808e7e821ab9ff080f53624ae97b42fa3e7e"],
    ["secrets.environmentScope",". has ( [\"secrets.environmentScope\"] ) , }","7bb78ae88368517d4112053e77e2808e7e821ab9ff080f53624ae97b42fa3e7e"],
    // #1333: shared secret feature, task coverage and management greeting requirements.
    ["secrets.attachments","secretRequirements = [ [\"secrets.attachments\"] , \"secrets.sealedUpload\" ,","898fe0a2a40d9cfbdf6713c9ce49e3e4b14495b7b5cb05b33a3b5567af4c1d04"],
    ["secrets.sealedUpload","[ \"secrets.attachments\" , [\"secrets.sealedUpload\"] , \"secrets.metadataEvents\" ,","898fe0a2a40d9cfbdf6713c9ce49e3e4b14495b7b5cb05b33a3b5567af4c1d04"],
    ["secrets.metadataEvents",", \"secrets.sealedUpload\" , [\"secrets.metadataEvents\"] , \"secrets.create\" ,","898fe0a2a40d9cfbdf6713c9ce49e3e4b14495b7b5cb05b33a3b5567af4c1d04"],
    ["secrets.changed",". includes ( [\"secrets.changed\"] ) ; }","942b567f2271d2e17399053474912680e300280e0b82a1ca33adb67c3eff73cf"],
    ["secrets.management","greeting , [ [\"secrets.management\"] , \"secrets.inventory\" ,","c78ebbfc8140fa4c694cdee1d2c80fcac80f74551e70eb5533cf3a8a17133231"],
    ["secrets.inventory","[ \"secrets.management\" , [\"secrets.inventory\"] , \"secrets.edit\" ]","c78ebbfc8140fa4c694cdee1d2c80fcac80f74551e70eb5533cf3a8a17133231"],
    ["secrets.edit",", \"secrets.inventory\" , [\"secrets.edit\"] ] ) ;","c78ebbfc8140fa4c694cdee1d2c80fcac80f74551e70eb5533cf3a8a17133231"],
    // #1464: task ask feature metadata. The dismissal verb has a resource.
    ["tasks.asks",". has ( [\"tasks.asks\"] ) && names","eddcae38c6b309ddfd33e6a27319b58632d4824366ac97e91f2240b8910a644d"],
    ["tasks.secretAttachments","greeting , [ [\"tasks.secretAttachments\"] , \"tasks.secretDetail\" ]","3f0e83eaf80c66857c0a39d6d6703b6ff31028b1391b955b30f63bab3c5c0c21"],
    ["tasks.secretDetail","[ \"tasks.secretAttachments\" , [\"tasks.secretDetail\"] ] ) ;","3f0e83eaf80c66857c0a39d6d6703b6ff31028b1391b955b30f63bab3c5c0c21"],
    ["tasks.waitingOnReviewApproval",". has ( [\"tasks.waitingOnReviewApproval\"] ) } ;","ff3c26228cffdd13600024281a4363cc6b2ea2987df6440a0eaf35471bd23d15"],
    // #179: one capability lookup; it offers the Rift install and produces no method.
    ["rift.install",". has ( [\"rift.install\"] ) } ,","c4ea02c519e97c5ed80dcc5f7766ebe04d038950ffa7759d55907e67b04e0522"],
    // #950: the icon capability and invalidation gate the three mapped resources.
    ["spaces.v1",") && [ [\"spaces.v1\"] , \"space.key_get\" ,",["f92a0de5", "94a3a397", "baf81ca0", "beb76622", "587d02ca", "754e911e", "8f1871ee", "50cda849"].join("")],
    ["project.space_changed",". includes ( [\"project.space_changed\"] ) ; }",["f92a0de5", "94a3a397", "baf81ca0", "beb76622", "587d02ca", "754e911e", "8f1871ee", "50cda849"].join("")],
    ["icons.v1","; return [ [\"icons.v1\"] , \"icon.list\" ,",["28568759", "8b0c21fe", "148afdf6", "6262edee", "516135fc", "d0aba712", "0982cfcb", "0feffb22"].join("")],
    ["icons.changed",". includes ( [\"icons.changed\"] ) ; }",["28568759", "8b0c21fe", "148afdf6", "6262edee", "516135fc", "d0aba712", "0982cfcb", "0feffb22"].join("")],
    // #748: the existing alert event gate also checks both single-alert verbs.
    ["alerts.v1",". has ( [\"alerts.v1\"] ) && eventsOf","bd6512dfda04026eaeb188f478486c5bc3830143bc5e726a00db18e1b20c4011"],
    ["alerts.changed",". includes ( [\"alerts.changed\"] ) ; return","bd6512dfda04026eaeb188f478486c5bc3830143bc5e726a00db18e1b20c4011"],
    ["changes.subscriptions",". has ( [\"changes.subscriptions\"] ) ; const","44d664fb9679f90836ed574cfbc0fb74fdd4b7f8ef358b0452764b3502b47030"],
    ["bridge.epoch",". has ( [\"bridge.epoch\"] ) , ackConfirmMethods",baseCapabilitiesFingerprint],
    ["bridge.epoch",". has ( [\"bridge.epoch\"] ) ) }",baseCapabilitiesFingerprint],
    ["changes.filesHints",". has ( [\"changes.filesHints\"] ) , kinds",baseCapabilitiesFingerprint],
    ["changes.projectSources",". has ( [\"changes.projectSources\"] ) , }",baseCapabilitiesFingerprint],
    ["git.projectSources",". has ( [\"git.projectSources\"] ) , showPaths",baseCapabilitiesFingerprint],
    ["git.showPaths",". has ( [\"git.showPaths\"] ) } ,",baseCapabilitiesFingerprint],
    ["term.projectSources",". has ( [\"term.projectSources\"] ) } ,",baseCapabilitiesFingerprint],
    ["fs.treePaged",". has ( [\"fs.treePaged\"] ) , projectSources",baseCapabilitiesFingerprint],
    ["fs.projectSources",". has ( [\"fs.projectSources\"] ) , projectSourcePath",baseCapabilitiesFingerprint],
    ["fs.projectSourcePath",". has ( [\"fs.projectSourcePath\"] ) , uploads",baseCapabilitiesFingerprint],
    ["fs.uploadBegin",". has ( [\"fs.uploadBegin\"] ) , largeUploads",baseCapabilitiesFingerprint],
    ["fs.largeUploads",". has ( [\"fs.largeUploads\"] ) , createDirectory",baseCapabilitiesFingerprint],
    ["fs.createDirectory",". has ( [\"fs.createDirectory\"] ) , createFile",baseCapabilitiesFingerprint],
    ["fs.createFile",". has ( [\"fs.createFile\"] ) , }",baseCapabilitiesFingerprint],
    ["requests.priority",". has ( [\"requests.priority\"] ) } ,",baseCapabilitiesFingerprint],
    ["models.dynamicCatalog",". has ( [\"models.dynamicCatalog\"] ) } ,",baseCapabilitiesFingerprint],
    ["rtc.clientLanCache",". has ( [\"rtc.clientLanCache\"] ) } ,",baseCapabilitiesFingerprint],
    ["errors.codes",". has ( [\"errors.codes\"] ) } ,",baseCapabilitiesFingerprint],
    ["diffs.perFile",". has ( [\"diffs.perFile\"] ) } ,",baseCapabilitiesFingerprint],
    ["bodies.pages",". has ( [\"bodies.pages\"] ) , mediaRawPages",baseCapabilitiesFingerprint],
    ["fs.mediaRawPages",". has ( [\"fs.mediaRawPages\"] ) } ,",baseCapabilitiesFingerprint],
    ["sync.device",". has ( [\"sync.device\"] ) , projectTasks",baseCapabilitiesFingerprint],
    ["sync.projectTasks",". has ( [\"sync.projectTasks\"] ) , task",baseCapabilitiesFingerprint],
    ["sync.task",". has ( [\"sync.task\"] ) , }",baseCapabilitiesFingerprint],
    ["tasks.review.snapshotRetired",". has ( [\"tasks.review.snapshotRetired\"] ) , ...",baseCapabilitiesFingerprint],
    ["tasks.review.reject",". has ( [\"tasks.review.reject\"] ) , author",baseCapabilitiesFingerprint],
    ["tasks.review.author",". has ( [\"tasks.review.author\"] ) , verdictDelivery",baseCapabilitiesFingerprint],
    ["tasks.review.verdictDelivery",". has ( [\"tasks.review.verdictDelivery\"] ) , comments",baseCapabilitiesFingerprint],
    ["tasks.reviewComments",". has ( [\"tasks.reviewComments\"] ) , commits",baseCapabilitiesFingerprint],
    ["tasks.review.commits",". has ( [\"tasks.review.commits\"] ) , commit",baseCapabilitiesFingerprint],
    ["tasks.review.commit",". has ( [\"tasks.review.commit\"] ) , since",baseCapabilitiesFingerprint],
    ["tasks.review.since",". has ( [\"tasks.review.since\"] ) , anchorCommit",baseCapabilitiesFingerprint],
    ["tasks.review.anchorCommit",". has ( [\"tasks.review.anchorCommit\"] ) , forTask",baseCapabilitiesFingerprint],
    ["tasks.review.forTask",". has ( [\"tasks.review.forTask\"] ) , taskChoices",baseCapabilitiesFingerprint],
    ["tasks.listSummaries",". has ( [\"tasks.listSummaries\"] ) , linkedTaskChoices",baseCapabilitiesFingerprint],
    ["tasks.listLinkedWorkspace",". has ( [\"tasks.listLinkedWorkspace\"] ) , pullRequests",baseCapabilitiesFingerprint],
    ["tasks.review.pullRequests",". has ( [\"tasks.review.pullRequests\"] ) , }",baseCapabilitiesFingerprint],
    ["tasks.commentReads",". has ( [\"tasks.commentReads\"] ) , timelinePaged",baseCapabilitiesFingerprint],
    ["tasks.timelinePaged",". has ( [\"tasks.timelinePaged\"] ) , context",baseCapabilitiesFingerprint],
    ["tasks.context",". has ( [\"tasks.context\"] ) , assignProjectAgent",baseCapabilitiesFingerprint],
    ["tasks.assignProjectAgent",". has ( [\"tasks.assignProjectAgent\"] ) , attachments",baseCapabilitiesFingerprint],
    ["tasks.attachments",". has ( [\"tasks.attachments\"] ) , watching",baseCapabilitiesFingerprint],
    ["tasks.watching",". has ( [\"tasks.watching\"] ) , doneSinceLeft",baseCapabilitiesFingerprint],
    ["tasks.doneSinceLeft",". has ( [\"tasks.doneSinceLeft\"] ) , commentUserNotifies",baseCapabilitiesFingerprint],
    ["tasks.commentUserNotifies",". has ( [\"tasks.commentUserNotifies\"] ) , listPaged",baseCapabilitiesFingerprint],
    ["tasks.listPaged",". has ( [\"tasks.listPaged\"] ) , listSummaries",baseCapabilitiesFingerprint],
    ["tasks.listSummaries",". has ( [\"tasks.listSummaries\"] ) , filterChoices",baseCapabilitiesFingerprint],
    ["tasks.filterChoices",". has ( [\"tasks.filterChoices\"] ) , counts",baseCapabilitiesFingerprint],
    ["tasks.counts",". has ( [\"tasks.counts\"] ) , lookup",baseCapabilitiesFingerprint],
    ["tasks.lookup",". has ( [\"tasks.lookup\"] ) , file",baseCapabilitiesFingerprint],
    ["tasks.listWatched",". has ( [\"tasks.listWatched\"] ) , listAttention",baseCapabilitiesFingerprint],
    ["tasks.listAttention",". has ( [\"tasks.listAttention\"] ) , listLinkedWorkspace",baseCapabilitiesFingerprint],
    ["tasks.listLinkedWorkspace",". has ( [\"tasks.listLinkedWorkspace\"] ) , listTracked",baseCapabilitiesFingerprint],
    ["tasks.listTracked",". has ( [\"tasks.listTracked\"] ) , listReviewMode",baseCapabilitiesFingerprint],
    ["tasks.listReviewMode",". has ( [\"tasks.listReviewMode\"] ) , listOrder",baseCapabilitiesFingerprint],
    ["tasks.listOrder",". has ( [\"tasks.listOrder\"] ) , listReadiness",baseCapabilitiesFingerprint],
    ["tasks.listReadiness",". has ( [\"tasks.listReadiness\"] ) , listExcludeAssignee",baseCapabilitiesFingerprint],
    ["tasks.listExcludeAssignee",". has ( [\"tasks.listExcludeAssignee\"] ) , bodyPrecondition",baseCapabilitiesFingerprint],
    ["tasks.bodyPrecondition",". has ( [\"tasks.bodyPrecondition\"] ) , waitingOn",baseCapabilitiesFingerprint],
    ["tasks.waitingOn",". has ( [\"tasks.waitingOn\"] ) , subtasks",baseCapabilitiesFingerprint],
    // #1224: sub-task capabilities are feature flags only; no adapter route.
    ["tasks.subtasks",". has ( [\"tasks.subtasks\"] ) , listSubtasks",baseCapabilitiesFingerprint],
    ["tasks.listSubtasks",". has ( [\"tasks.listSubtasks\"] ) , }",baseCapabilitiesFingerprint],
    ["compaction.harnessThresholds",". has ( [\"compaction.harnessThresholds\"] ) , harnessDefault",baseCapabilitiesFingerprint],
    // #205: harness-default compaction support is a greeting capability, never an RPC method.
    ["compaction.harnessDefault",". has ( [\"compaction.harnessDefault\"] ) } ,",baseCapabilitiesFingerprint],
    ["conversations.settings",". has ( [\"conversations.settings\"] ) , reset",baseCapabilitiesFingerprint],
    ["conversation.reset",". has ( [\"conversation.reset\"] ) } ,",baseCapabilitiesFingerprint],
    ["github.repos",". has ( [\"github.repos\"] ) } ,",baseCapabilitiesFingerprint],
    // #948: feature names gate the controls. Only the two set_inbox_pin methods are requests.
    ["inbox.pin",". has ( [\"inbox.pin\"] ) && satisfies",baseCapabilitiesFingerprint],
    // #1622: the greeting advertises dates on existing agent and task reads.
    ["inbox.messageFacts",". has ( [\"inbox.messageFacts\"] ) } ,",baseCapabilitiesFingerprint],
    ["messages.context",". has ( [\"messages.context\"] ) } ,",baseCapabilitiesFingerprint],
    ["threads.postOperations",". has ( [\"threads.postOperations\"] ) , attachmentChunks",baseCapabilitiesFingerprint],
    ["thread.attachmentChunks",". has ( [\"thread.attachmentChunks\"] ) , leanActivity",baseCapabilitiesFingerprint],
    ["threads.leanActivity",". has ( [\"threads.leanActivity\"] ) , dismissFailed",baseCapabilitiesFingerprint],
    ["threads.dismissFailed",". has ( [\"threads.dismissFailed\"] ) , replies",baseCapabilitiesFingerprint],
    ["thread.replies",". has ( [\"thread.replies\"] ) , userMessages",baseCapabilitiesFingerprint],
    ["branches.finishDelete",". has ( [\"branches.finishDelete\"] ) } ,",baseCapabilitiesFingerprint],
    ["push.registerKey",". has ( [\"push.registerKey\"] ) , revokeKey",baseCapabilitiesFingerprint],
    ["push.revokeKey",". has ( [\"push.revokeKey\"] ) } ,",baseCapabilitiesFingerprint],
    ["agents.createdBy",". has ( [\"agents.createdBy\"] ) , projectWorkers",baseCapabilitiesFingerprint],
    ["agents.projectWorkers",". has ( [\"agents.projectWorkers\"] ) , projectWorkerSurfaces",baseCapabilitiesFingerprint],
    ["agents.projectWorkerSurfaces",". has ( [\"agents.projectWorkerSurfaces\"] ) , rename",baseCapabilitiesFingerprint],
    ["project.update_source",". has ( [\"project.update_source\"] ) , syncBase",baseCapabilitiesFingerprint],
    ["sources.syncBase",". has ( [\"sources.syncBase\"] ) , syncBasePath",baseCapabilitiesFingerprint],
    ["sources.syncBasePath",". has ( [\"sources.syncBasePath\"] ) } ,",baseCapabilitiesFingerprint],
    ["environments.create",". has ( [\"environments.create\"] ) , addedSources",baseCapabilitiesFingerprint],
    ["projects.addedSources",". has ( [\"projects.addedSources\"] ) , archive",baseCapabilitiesFingerprint],
    ["projects.archive",". has ( [\"projects.archive\"] ) , projectRename",baseCapabilitiesFingerprint],
    ["projects.rename",". has ( [\"projects.rename\"] ) , environmentRename",baseCapabilitiesFingerprint],
    ["environments.rename",". has ( [\"environments.rename\"] ) , secrets",baseCapabilitiesFingerprint],
    ["secrets.environmentScope",". has ( [\"secrets.environmentScope\"] ) , deleteEnvironment",baseCapabilitiesFingerprint],
    ["environments.delete",". has ( [\"environments.delete\"] ) , deleteProject",baseCapabilitiesFingerprint],
    ["projects.deleteTasks",". has ( [\"projects.deleteTasks\"] ) , deletePreview",baseCapabilitiesFingerprint],
    ["projects.deletePreview",". has ( [\"projects.deletePreview\"] ) , }",baseCapabilitiesFingerprint],
    ["workspace.measure_sizes",". has ( [\"workspace.measure_sizes\"] ) , setLocked",baseCapabilitiesFingerprint],
    ["workspace.set_locked",". has ( [\"workspace.set_locked\"] ) , setAutoSuspend",baseCapabilitiesFingerprint],
    ["workspace.set_auto_suspend",". has ( [\"workspace.set_auto_suspend\"] ) , suspends",baseCapabilitiesFingerprint],
    // #2196: actions require both advertised operations. The requests are audited in workspaceSuspension.js.
    ["workspace.suspend",". has ( [\"workspace.suspend\"] ) && names",baseCapabilitiesFingerprint],
    ["workspace.resume",". has ( [\"workspace.resume\"] ) , }",baseCapabilitiesFingerprint],
    ["webhooks.v1",". has ( [\"webhooks.v1\"] ) && eventsOf",baseCapabilitiesFingerprint],
    ["webhooks.changed",". includes ( [\"webhooks.changed\"] ) } ,",baseCapabilitiesFingerprint],
  ],
  "core/bridgeApi/v1/writeMethods.js": [
    ["stream.start",", \"writes.subscribe\" , [\"stream.start\"] , \"term.attach\" ,","33c4ebe0b0f62912e1c6d8df14ccb62831488abd785fa6eaa66337243ef6237a"],
  ],
  "core/bridgeEpoch.js": [
    ["bridge.epoch",". includes ( [\"bridge.epoch\"] ) ; const","bcaa5d51d4585cacc7f1ecfaf03a38809bc80321b16cd75bfcc28d58773e1373"],
  ],
  "core/cacheSync.js": [
    ["build.cacheSync","const SYNC_LOCK = [\"build.cacheSync\"] ; export const","f2160711e2b162e0f91fe453ac136176a51044a2a1195c1aa76e865b26b57f6e"],
  ],
  "core/changeEvents.js": [
    ["compaction.changed","kinds : [ [\"compaction.changed\"] ] , mode","d80859e50787b38542f8ff59bc31fcc158cf0700427d6885eae12a91c14291f1"],
    ["secrets.changed","kinds : [ [\"secrets.changed\"] ] , enabled","fa4d75f75840e9b10ca1baa1892858ed56eb8b2ea2d43c3b1d160723d805826e"],
    ["files.hints",". includes ( [\"files.hints\"] ) ) ;","696d73df4befe57fd7f675bf2f6987edd81138ce7ab50f6fc79994f47cc2f3ba"],
    ["writes.confirmed","( [ [ [\"writes.confirmed\"] , dispatchWriteConfirmation ]","06d4c42e09cfd3e624d0ea7aaa97f7753fe7b0cbbfa181303be348210ace0719"],
    ["writes.progress","] , [ [\"writes.progress\"] , dispatchWriteConfirmation ]","06d4c42e09cfd3e624d0ea7aaa97f7753fe7b0cbbfa181303be348210ace0719"],
    // #950: the icon directory listens for this invalidation.
    ["project.space_changed","] , [ [\"project.space_changed\"] , ( _payload",["ae71aa1d", "717c25a1", "56d5476f", "66fa5407", "d0aae432", "8cbaf993", "22b176bf", "0b3fa4fd"].join("")],
    ["icons.changed","] , [ [\"icons.changed\"] , ( _payload",["aa0ed33d", "63c3197c", "f2643aad", "d06a1478", "68dd67f6", "79ed7dca", "7ab7d1ee", "5cab9dec"].join("")],
    ["models.changed","] , [ [\"models.changed\"] , ( _payload","33ace9748a13b4576ffe10b64014d642396cfb0f1a542e1a4b41fd9e51122e9c"],
    ["harnesses.changed","] , [ [\"harnesses.changed\"] , ( {","33ace9748a13b4576ffe10b64014d642396cfb0f1a542e1a4b41fd9e51122e9c"],
    ["compaction.changed","] , [ [\"compaction.changed\"] , ( payload","33ace9748a13b4576ffe10b64014d642396cfb0f1a542e1a4b41fd9e51122e9c"],
    ["secrets.changed","] , [ [\"secrets.changed\"] , ( payload","33ace9748a13b4576ffe10b64014d642396cfb0f1a542e1a4b41fd9e51122e9c"],
    ["webhooks.changed","] , [ [\"webhooks.changed\"] , ( payload",["90d7710d", "3c835685", "3c2d80c4", "8ae1c793", "ca1a9740", "60622e1d", "585c2139", "0e380ae6"].join("")],
    // #425: a push the alert cache listens to; it names no request.
    ["alerts.changed","] , [ [\"alerts.changed\"] , ( payload",["8a0e7e0d", "6a71fdd2", "dbc996bc", "79a5738b", "359a6bff", "254e5242", "59dbed26", "4c2cbe1c"].join("")],
    // #410: a push the project pages listen to; it names no request.
    ["project.library_changed","] , [ [\"project.library_changed\"] , ( payload",["f2b25072", "14911fa5", "82e66dbe", "7969935d", "1d0adb3d", "5d8a9ccc", "1f8d73f3", "50bc8917"].join("")],
    ["tasks.waitingOn",". includes ( [\"tasks.waitingOn\"] ) ; void","78fb083ca669f15d9d499f30f3d7ff2ad5fcd03843154fcb252eaea0d6364cc1"],
    ["inbox.pin","( method !== [\"inbox.pin\"] || adapter .","3a92a0cda3bda50a4efc310c0ebc016ca314d1b8e950d954cba02e53c044a66d"],
  ],
  "core/inboxPin.js": [
    ["inbox.pin","( deviceId , [\"inbox.pin\"] ) === true","88b18e93741dd17ed3998758e744210624cdfc53e58b802c205fa94d00302192"],
  ],
  "core/changesComments.js": [
    ["tr.dhl",". querySelectorAll ( [\"tr.dhl\"] ) . forEach","59b3ec16ee0eabb270d2385e808eadb445fc838f0d8ee244d927ace3e474619a"],
    ["td.ln",". querySelector ( [\"td.ln\"] ) ; }","39ba68f95e9b69b4cd897a790198381873ab29b99dcc9c88519940daccdf29b5"],
  ],
  "core/changesModel.js": [
    ["uv.lock","Set ( [ [\"uv.lock\"] , \"poetry.lock\" ,","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
    ["poetry.lock","[ \"uv.lock\" , [\"poetry.lock\"] , \"Pipfile.lock\" ,","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
    ["yarn.lock",", \"package-lock.json\" , [\"yarn.lock\"] , \"pnpm-lock.yaml\" ,","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
    ["bun.lockb",", \"pnpm-lock.yaml\" , [\"bun.lockb\"] , \"Cargo.lock\" ,","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
    ["composer.lock",", \"Gemfile.lock\" , [\"composer.lock\"] , \"mix.lock\" ,","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
    ["mix.lock",", \"composer.lock\" , [\"mix.lock\"] , \"go.sum\" ,","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
    ["go.sum",", \"mix.lock\" , [\"go.sum\"] , ] )","6d88265fa6eda2c147b159e4420d1912f13390d93023dcd04b99eb8d2efc71b8"],
  ],
  // #481: the storage key of the code wrap choice.
  "core/codeWrap.js": [
    ["build.codeWrap","const WRAP_KEY = [\"build.codeWrap\"] ; const WRAP_ATTRIBUTE","5ffa7944a3487b719f230b5f4321082c9e018b64d88537a06dcbc41478fd47be"],
  ],
  "core/compose.js": [
    ["build.captureQueue","const CAPTURE_QUEUE_KEY = [\"build.captureQueue\"] ; export const","82480bc47e97b2ae413437020b4a75718be0efc9b10f85941277fe27d0026b37"],
  ],
  "core/diffSort.js": [
    ["build.diffSort","const DIFF_SORT_KEY = [\"build.diffSort\"] ; export const","b8275952e34706203de4010573712019b9dcb24af34f7c98a7794e448ef7567b"],
  ],
  "core/directoryRail.js": [
    ["build.sidebarCollapsed","const SIDEBAR_COLLAPSED_KEY = [\"build.sidebarCollapsed\"] ; const storeOf","826cb0023b29c49e39c0fa83adc7a5fe119fabab1cf11a7784e9617103db6581"],
  ],
  "core/inboxRowActions.js": [
    // #345: the two greeting capabilities that offer Snooze and agent Done; neither is a method.
    ["inbox.snooze", "const SNOOZE_METHOD = [\"inbox.snooze\"] ; const COMPLETE_CHAT_METHOD", "84dffc853030aa88dc7ea7a9b57d05f83a41cb057bdeaaf39571a933f2e5c48d"],
    ["inbox.completeChat", "const COMPLETE_CHAT_METHOD = [\"inbox.completeChat\"] ; const SNOOZE_WORDS", "b9fcc24caa3a053620a58d0fa54b2c992ca6fa67624fb2a32dcc2ed577002562"],
  ],
  "core/navigationVisits.js": [
    ["build.navigation.previous","const TAB_KEY = [\"build.navigation.previous\"] ; const trackers","3206e95b6e23daf65fdc6baad67c4da1b71cd4755605050775f71e498dbdbc37"],
  ],
  "core/taskSecretSupport.js": [
    // #1287: classify a caller-supplied method. Slice 9 owns the read route.
    ["tasks.secretDetail","( method === [\"tasks.secretDetail\"] ) return true","483579e6fab352ee3e23427735aec2f52729d6ee9be03fa146a0dbc5a7de4a3b"],
  ],
  "core/httpSession.js": [
    ["writes.confirmed","( ! [ [\"writes.confirmed\"] , \"writes.progress\" ]","f18c0c901618e0fa60c5b764429dc17bfe9267b2b04576dce46159b37451e991"],
    ["writes.progress","[ \"writes.confirmed\" , [\"writes.progress\"] ] . includes","f18c0c901618e0fa60c5b764429dc17bfe9267b2b04576dce46159b37451e991"],
    // #1333: checks the manifest descriptor for the optional management operations.
    ["secrets.inventory",". has ( [\"secrets.inventory\"] ) && routes","d57458cf31fa5589e0e9789e37d11b116cdedfb7fba3a326f83f83891da49eeb"],
    ["secrets.edit",". has ( [\"secrets.edit\"] ) ; const","d57458cf31fa5589e0e9789e37d11b116cdedfb7fba3a326f83f83891da49eeb"],
  ],
  "core/secretManagementSupport.js": [
    // #1333: classify caller-supplied methods before transport dispatch.
    ["secrets.inventory","Set ( [ [\"secrets.inventory\"] , \"secrets.edit\" ]","4521d160d213a348220a568a5ea710cc03c2831cdb0c109358ad1f1371f928b0"],
    ["secrets.edit","[ \"secrets.inventory\" , [\"secrets.edit\"] ] ) ;","4521d160d213a348220a568a5ea710cc03c2831cdb0c109358ad1f1371f928b0"],
    ["secrets.inventory","( method === [\"secrets.inventory\"] ) return params","3248a34afc438d01f59839f98288982a9a5557208fb1a2e924ba12948e85b26e"],
  ],
  "core/peerLink.js": [
    ["rtc.diagnostics","] , [ [\"rtc.diagnostics\"] , receiveCandidateDiagnostic ]","4448b1282477bfb9c6ed1d5b46934f4b21fb358494a5cfdb2c0e66a5961690a3"],
  ],
  "core/railMode.js": [
    ["build.inbox.view","const RAIL_VIEW_KEY = [\"build.inbox.view\"] ; export const","e73b4ed0b13201a13d5470f2a8ba8950f0368e40b398f6bb3245af4fefb77a16"],
    ["build.inbox.folded","const FOLDED_PROJECTS_KEY = [\"build.inbox.folded\"] ; export const","c1ab98d6500b1cd02b0622be2d3293ffb0daba16f73b43cf6e9d0ad6da47d86d"],
  ],
  "core/sessionRpc.js": [
    // #1943: a push type let through before the greeting; no method.
    ["rtc.diagnostics","[ \"rtc.ice\" , [\"rtc.diagnostics\"] ] ) ;","c60e0616156addcfd2fc341fbcc11947739252ed32114dbda69c77b3c6422f6f"],
    ["writes.confirmed","\"ack\" || [ [\"writes.confirmed\"] , \"writes.progress\" ]","80db7e5b7207daa0c7240a67f0e355ef95e66f90df7804a8cd292ee6dcc73163"],
    ["writes.progress","[ \"writes.confirmed\" , [\"writes.progress\"] ] . includes","80db7e5b7207daa0c7240a67f0e355ef95e66f90df7804a8cd292ee6dcc73163"],
  ],
  "core/syncDiagnostics.js": [
    ["project.agents",", \"worktree.diff\" , [\"project.agents\"] , \"changes.subscribe\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["thread.list",", \"changes.unsubscribe\" , [\"thread.list\"] , \"thread.get\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["thread.get",", \"thread.list\" , [\"thread.get\"] , \"thread.page\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["thread.read",", \"thread.page\" , [\"thread.read\"] , \"conversation.get\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["conversation.get",", \"thread.read\" , [\"conversation.get\"] , \"conversation.list\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["conversation.list",", \"conversation.get\" , [\"conversation.list\"] , \"messages.list\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["messages.list",", \"conversation.list\" , [\"messages.list\"] , \"messages.get\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["messages.get",", \"messages.list\" , [\"messages.get\"] , \"tasks.review.list\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
    ["tasks.review.list",", \"messages.get\" , [\"tasks.review.list\"] , \"tasks.review.get\" ,","c315d26ed94189e1621144d5736f4bb9c0da7cf78a7bfa4b91698875e9757c36"],
  ],
  "core/directoryPages.js": [
    ["files.hints","=== true ? [\"files.hints\"] : \"files\" ;","e0b43d221518e8f485d3f8538fbc8d3f53d0610feb46a530cc29cc86a3e6b748"],
  ],
  "core/directoryWatcher.js": [
    ["files.hints",". includes ( [\"files.hints\"] ) , }","80ce1e7567d7b35f7f88f16ce06c4516c6f428a377448e5498128906bd83b824"],
  ],
  "core/taskReviewFiles.js": [
    ["files.hints","deviceId ) === [\"files.hints\"] ) { const","e1a8c5fdf46a4e625590ae2fb4e03799d5dd878b7f652502adc904229b07e8ad"],
    ["files.hints","deviceId ) !== [\"files.hints\"] ) return legacyLiveChanges","710cab5b81667a384a13f72b7d79a77d4543a5885ac47cb09183e57c2b6f8fe8"],
    ["files.hints","deviceId ) === [\"files.hints\"] ; const target","8b39c2ece19ccd6b906b88a1b2d51c6af5dde27e9d81e44392cf41cb7ebc5e49"],
  ],
  "core/terminalWebSocket.js": [
    // Slice A's terminal-websocket-v1.json defines this handshake subprotocol
    // and the three incoming terminal frame names. These uses are WSS metadata.
    ["build.term.v1","const TERMINAL_PROTOCOL = [\"build.term.v1\"] ; export const","5ed0baf885c80a3267047d648e7f9eb25715013e30c888266b325f65dc277aa6"],
    ["term.output",") { case [\"term.output\"] : return validOutput","e62cedfaa6ee046ff220631a5fe19f2de7571eb0f12f14b20e655cf0e8ad0568"],
    ["term.closed",") ; case [\"term.closed\"] : return text","facf8bbdb3882847df9165e44982914f1eb0577cbf48e742b4b594bbd71bf08c"],
    ["term.reset",". type === [\"term.reset\"] && ! Object","a4922f24d94cb170b852e1297ea1d7a52fb7013efd8ccc7e7ccd1d03c62f8183"],
  ],
  "core/theme.js": [
    ["build.theme","const THEME_KEY = [\"build.theme\"] ; export const","b0731e85abede6f4d672fc6c2cfb60a58b3581f4a5d5f0a562805caf4fae7f29"],
  ],
  // #846 stores the Loop choice only in localStorage.
  "core/videoPlayer.js": [
    ["build.video.loop","const LOOP_KEY = [\"build.video.loop\"] ; const HIDE_AFTER_MS",["55c9e230","5dd48ddd","d3260987","064fd67a","9632e72b","783e8646","19cf6a02","7e006414"].join("")],
  ],
  "core/workspaceDefaults.js": [
    ["build.workspaceDefaults","const WORKSPACE_DEFAULTS_KEY = [\"build.workspaceDefaults\"] ; const isObject","1b084ca93def9101b157b6ba04d29622dea1011f35e2b77c5f8bfcb7cd36dc6f"],
  ],
  "core/writeOperationEffects.js": [
    ["writes.confirmed",". type !== [\"writes.confirmed\"] || frame .","1c0117eda5a432a7f31c234af0b7ff229098b9370429242b6da275fdd319db25"],
  ],
  "core/writeOperationIntent.js": [
    ["writes.confirmed",", type : [\"writes.confirmed\"] } ; if","dac96cc8f68df7d2e09f2e50ce2d4a4e77ebfd54fb7813bbc1317dabd6d4f4a8"],
    ["writes.confirmed",", type : [\"writes.confirmed\"] } ; }","2795e7db179ba7f242de1da4e2c5374014e01a2176db36eb7c134a3ad5e54510"],
  ],
  "core/writeOperations.js": [
    ["bridge.epoch","?. includes ( [\"bridge.epoch\"] ) && greeting","243a711ff8c91090039d1ffe6381ee585bc1140162f39790fff7e5ade4a94fad"],
    // #693: the thread.post replay guard checks the greeting before it sends reply_to.
    ["thread.replies","?. includes ( [\"thread.replies\"] ) ) {","d358c9ba99c10e4fbb7a2794302916b188916b2b48b5900c7c6fa25c656a6966"],
    ["writes.confirmed","{ type : [\"writes.confirmed\"] , operation_id :","31545bdb087ec26aef325f6b4cf1527dafc45363de18af59526ee77e727625ed"],
    ["writes.progress","?. type !== [\"writes.progress\"] ) return applyFrame","5f285552dbc8815a63d3a48a44366608ef6006aed58f2e6fd0da7eba36c92859"],
    ["writes.confirmed",". type === [\"writes.confirmed\"] ) await confirm","fc7814e39ce3ed405f1ea69157ed241114a19cae1bc1e82c992227434461e8e9"],
    ["writes.confirmed",". type !== [\"writes.confirmed\"] ) return false","a3baa2366329368c852eaeaeb88463572c57f72296698d2135dd910b7ec7ccb1"],
    ["bridge.epoch","?. includes ( [\"bridge.epoch\"] ) ) await","7c787332c8e6015f1f2ed010aadd1ebeb550f2a72eb52c8ef56a130374268a4a"],
  ],
  "push.js": [
    ["build.push.open","const PUSH_OPEN_MESSAGE = [\"build.push.open\"] ; const APP_PATH","775dbce78b514f4ccd8decfa36d864808fefb900917354d36bef33db28eaca43"],
  ],
  "terminal/paneSession.js": [
    // Shared terminal push demultiplexing and agent rekeying.
    ["term.reset",". type !== [\"term.reset\"] || ! String","acb5b711da517a30b3c58819241e4b7fefc6e9d142028279c693847679d2b0d9"],
    ["term.output",". type !== [\"term.output\"] && p .","b7ac576602b69e7788b3d349fd7c88e92346daa2fb481d0058be97d6ca8008a5"],
    ["term.reset",". type !== [\"term.reset\"] ) return ;","b7ac576602b69e7788b3d349fd7c88e92346daa2fb481d0058be97d6ca8008a5"],
    ["term.output",". type === [\"term.output\"] || p .","f4876e4363a4c0a5fbffd167f2dd0daa9177bba4ec417a59fc96309aa33bace6"],
    ["term.reset",". type === [\"term.reset\"] ) { this","f4876e4363a4c0a5fbffd167f2dd0daa9177bba4ec417a59fc96309aa33bace6"],
    ["term.closed",". type === [\"term.closed\"] ) { if","0bd0e815159a22798b5a7c99442bf8e7596f328b4d9443124b96dd5dc3be6ba9"],
  ],
  "terminal/session.js": [
    // RTC terminal output is a push; terminal RPCs use the encrypted session.
    ["term.output",". type === [\"term.output\"] ) { if","9aa1852b013ca56082b3454c84b3560ff2558175c47ce2ee121d718508278425"],
  ],
  "terminal/webSocketSession.js": [
    // WSS reset frames are admitted separately from ordinary output.
    ["term.reset",". type === [\"term.reset\"] ) ; const","dc09584635c1047f054ad6cc510c13e5f0ffd909239488c288e645a9834bedf7"],
    ["term.reset",". type === [\"term.reset\"] ? 0 :","2940578e82dbf97376c6c68895a43159cb35ff0dcd0fa3dfabb0981a57ca7f81"],
    ["term.reset",". type === [\"term.reset\"] ? resets :","9de3d07719f5d094e3a07349462f2aca8e6cb3baa98fa21111b2837aa54701bc"],
    ["term.reset",". type === [\"term.reset\"] , data :","0990afb19f0e23edb40e9af1cce667ec6168443b4ffd00524c25bf02f39c0b8c"],
  ],
  "core/writeOperationProgress.js": [
    // Exact capability lookup; this literal is never a method producer.
    ["environments.create",", capability : [\"environments.create\"] } ] ,","e0ea7e8f5be227dc217aadf5c0f21a06b1add39c05ea7e058a79e1c5966133a1"],
    ["environments.create",", capability : [\"environments.create\"] , recoveryAction :","e0ea7e8f5be227dc217aadf5c0f21a06b1add39c05ea7e058a79e1c5966133a1"],
    ["writes.confirmed","{ type : [\"writes.confirmed\"] , operation_id :","370627743b292ef60a20ca2575dd89f495ed572042809ce7d21773a999d6dc77"],
  ],
};

// Staged consumers remain real methods. Exclude only an audited occurrence
// until its bridge wire/HTTP owner lands; mapped methods must retire the entry.
const v2TaskRoutes = [
  ["TASK_LIST_CAPABILITY", "v2.tasks.list", "/v2/projects/{project}/tasks"],
  ["TASK_DETAIL_CAPABILITY", "v2.tasks.detail", "/v2/tasks/{task}"],
  ["TASK_TIMELINE_CAPABILITY", "v2.tasks.timeline", "/v2/tasks/{task}/timeline"],
  ["TASK_COMMENTS_CAPABILITY", "v2.tasks.comments", "/v2/tasks/{task}/comments"],
];
const v2FrameCapability = "v2.request";
const stagedConsumerExclusions = {};

// Conservatively pin source containing method-shaped producers, recognized
// RPC calls or audited metadata. This catches changed alias/assignment edges
// in reviewed files without claiming the
// lexical scanner performs JavaScript dataflow analysis. Exact source hashes
// also preserve line-break/automatic-semicolon-insertion differences.
// Split public digests into short display parts so secret scanners do not
// mistake a file name containing "Key" plus a SHA-256 for a credential.
// Each key pins the entire named spa/src file, including assignment edges.
// #1009: download adds scoped fs.read (whole/paged); directory actions retain
// NEW_ENTRIES and the existing upload RPC wrapper/queue. No new route or
// dynamic method producer. #1008 changes preview classes only.
// taskReviewActions/Feedback now delegate to the inventoried taskReviewMerge/Batch
// modules; neither delegating view has its own RPC/producer occurrence.
// #894 finite metadata/call-edge audit: docs/task-query-cost/http-resource-coverage-audit.md
// #693: Reply uses the existing thread.post and tasks.comment writes with reply_to.
// The greeting and replay guard inspect thread.replies. The remaining changes
// carry quote data in drafts, cache rows and overlays or navigate existing history.
// #695: project_only_creation gates the existing durable environment methods.
// The greeting and bridge.epoch checks remain metadata. Repair dispatches
// project.ensure_conversation and agent.list by their mapped literal names.
// The Inbox, settings and project page still delegate creation to the wizard.
// #965: Only module loading can retry. Callers still dispatch the same
// RPC methods and payloads once the module arrives.
// #1050: Space filters, navigation, draft retention and notices keep existing dispatch.
// The project and environment creation paths add space_id to existing payloads.
// #1056: Retrying a waiting route and scoping upload trays to a device context
// change local state only. The dispatch methods and payloads are unchanged.
const sourceFingerprintParts = {
  "core/spacesSync.js": ["3bf95eaa", "bf68b645", "f3b3e4da", "d663ff88", "e578b4a8", "274c217a", "c9d02d2d", "bfcf73f5"],
  "core/spacesCrypto.js": ["29001ad0", "1a5b3913", "696c4d22", "fe717781", "e90d1739", "1bbe3f22", "3bcb9811", "0a57a619"],
  "core/spaces.js": ["ec63170c", "5447fffb", "5feb0941", "4254aad2", "53ba6f59", "915eb8fc", "286db2da", "106a2c03"],
  "core/mermaidRenderer.js": ["b127d174", "2f81b4d2", "c8976da9", "d7022fd4", "168191c9", "d5639e9a", "0b8a0bb8", "d5efeef4"],
  "core/streamDownload.js": ["a2b37ac4", "5bc5491e", "6125265e", "7aa92f16", "e32db59b", "39721764", "0aa513a1", "6a435d7c"],
  "core/fileTransfer.js": ["514ffb00", "b280a7f2", "e6edd866", "a9ad8ba6", "77f4b6ec", "bd997661", "dbf4fb1a", "cf52edbf"],
  "core/attachmentUpload.js": ["281209ff", "14515201", "6cfc80f4", "d6531d6e", "8f3a0f8b", "fc0c625c", "d9a6ca0f", "7c2891c4"],
  // #2060: opt in on models.list and map it to the same bodyless HTTP resource.
  // Dynamic selection checks reuse existing create, choose, settings and assignment verbs.
  "core/dynamicModelCatalog.js": ["58062972", "4fed3e58", "68e1cf5f", "18f2392f", "b29a90bc", "2b505277", "5a4f3a93", "63277904"],
  "core/httpRoutes.js": ["6fe03c10", "e3885f12", "64f2d1ef", "dd2af7b2", "c284d617", "87ec0e8a", "942ac8a5", "53022522"],
  // #719: tasks.commentReads gates comment_reads on changes.subscribe. Reconnect
  // and overflow reuse sync.snapshot for open tasks. Timeline pages and write
  // overlays keep readers locally. No new RPC methods or dispatch targets.
  // #717: cached coordinator labels in the rail and task list. Project rename
  // confirms the roster through the existing fenced agent.list reader.
  // #425: conversation.set_level and tasks.set_level, by their literal names.
  "core/levelChanges.js": ["bd162760", "deb8423b", "6f2f7e92", "367aa38b", "413e3564", "0595769e", "4bb4d11f", "1aae7d1c"],
  // #425: alerts.list, by its literal name.
  "core/alertSync.js": ["90cc4f50", "3c29a5d0", "95dca9ea", "2c6c0893", "6f29144a", "a8e61786", "b7c8261e", "21483961"],
  // #425: one reviewed dispatch, whose method is one of the two in the frozen VERBS table: alerts.answer and alerts.clear.
  // #509: a failure is noted and announced in fixed words; the dispatch, its methods and params are unchanged.
  // #1978: voice answers through here too, and a refusal is told by refusedByBridge; methods and params are unchanged.
  "core/alertActions.js": ["410f2fe0", "49fdb65a", "3c2950e2", "f3f87fda", "692450af", "5fcd8633", "7fab0bbf", "8216ccc9"],
  // #748: literal alerts.snooze and alerts.unsnooze; source snoozes reuse inboxRowActions.
  "core/alertSnooze.js": ["fa762d01", "7ce17473", "26a5a4cf", "b0d7a076", "6c5af448", "7d9d6db2", "48dabcf4", "4bf97f77"],
  // #1099: Environment-selector list/revoke/audit use the existing mapped secrets resources; Add only navigates.
  // #1111: omit unusable audit timestamps; existing secret RPC methods/selectors unchanged.
  "core/environmentSettingsSecrets.js": ["d246b59f", "d6803814", "5a973020", "9db3f42b", "1c7e6ab1", "a05b66f8", "d34ecb3d", "3544878e"],
  // #1098: reviewed badge-only edits in theme, settings rows, and creation
  // progress. Cached identity/paint changed; RPC calls, methods, dynamic sites,
  // metadata exemptions, and assignment edges to dispatch are unchanged.
  // #1073 round 2: cache-owned archive boundaries gate local comment
  // constructors and draft writes; RPC methods/selectors remain unchanged.
  // #1073 review: project/environment rename use separate named capabilities;
  // archive refusal recovery observes project task/review and filtered workspace
  // cache rows. Source read-only controls and file-menu guards add no RPC verbs.
  // #1073: archive observation forwards the caller unchanged; restore, rename,
  // and environment edits require a fresh capable greeting and publish cache
  // projections. Archive retries retain only an opening-owned in-flight latch;
  // cached archive transitions retire Files menus without changing RPC edges. Source cards translate only the three SOURCE_METHODS keys.
  // #261, #297: only composer selectors changed; RPC call sites and params are unchanged.
  // #367: the lock that holds nothing also answers readOnly; the archive-fenced caller is unchanged.
  // #467: the lock forwards onArchiveChanged, a repaint; it still passes no callRpc, and the archive-fenced caller is unchanged.
  "core/archivedProjectView.js": ["7b874512", "db2c1d67", "428ca5d7", "457710a2", "f1f9fba6", "7a60bdaf", "40ccaca8", "ffedb6b0"],
  "core/environmentWrites.js": ["035dbf26", "683d9297", "9306e4cc", "51f549d6", "c0cad335", "51198b2c", "3981d520", "129d2b31"],
  // #1099: Mounts the metadata section; existing environment edit dispatch remains unchanged.
  "sheets/environmentSettings.js": ["d3931e55", "c306c9da", "f3955b97", "83b61b55", "03650588", "3be56307", "0749e11f", "c050974a"],
  "sheets/projectGeneral.js": ["87b45958", "1142f2ad", "7dd97fe0", "07005964", "3820e248", "1d9ce567", "c506d495", "621d39ce"],
  // #1065: cached eligibility is separate from current-greeting dispatch; epoch and genuine no-epoch legacy paths wrap existing source calls.
  // Action-specific device preflight can refuse before ownership admission; it sends no RPC.
  "core/sourceOwnership.js": ["4dc6b96f", "5e384a49", "1765f57d", "c78540f8", "5cb6e253", "d7e82c0f", "80b93292", "b28dfe55"],
  // #1065: accepted navigation notifies only opted-in project settings; RPC edges are unchanged.
  // #275: Device settings and the dashboard are pages with their own history entries; no RPC edge changed.
  // #1851: Tests dispose their router listeners between cases. No RPC edge changed.
  // #324: the Device dialog overlays the page and guarded Voice navigation still checks authority.
  // #1952: A stopped router no longer returns the focus after a late page draw. No RPC edge changed.
  // #448: an old agents overview link is rewritten to its page and asks the shell for the usual chat; no RPC, alias or producer edge changes.
  // #672: canonical device settings links and the way back to a project's row; no RPC edge changed.
  "app.js": ["e5e8a9b3", "3161b825", "a7d55ecb", "85d7cd2c", "74836e3a", "71820f3e", "e80f9e64", "b1b97a75"],
  // #234: deviceFilter starts as an empty list of device IDs. It narrows cached lists and can default a creation target (see inboxView.js); no RPC method or producer, and the selected-device key is unchanged.
  // #275: Adds the standing page's own answer to a route change; no RPC edge changed.
  "appState.js": ["2c236b37", "99784c4d", "cfddc714", "7b0c1d80", "0f0ea3aa", "33c9d786", "141dffec", "341b1d36"],
  // #1176: the existing issuer mint requests carry a target device ID.
  // #1180: cache selection fences connection attempts and leaves existing RPC routes intact.
  // #1471: Greeting recovery runs on the accepted opening using the existing chat operations.
  // #1909: hands the peer link to the session's voice; RPC dispatch is unchanged.
  // #879: Selection guards fence attempts and greetings. Peer signaling and settings forwarding use the same session and context calls.
  // #897: app and terminal peers select renewal on the issuer ICE fetch. Both RPC forwarders keep their existing method sources.
  // #968: Automatic can defer adoption after the same checked greeting. No RPC or signaling change.
  // #963: A lost peer listed offline can dial again on the next online poll. Both RPC forwarders are unchanged.
  "connection.js": ["5a0671e6", "64558c21", "10b6f730", "555a958c", "453d61bd", "fc9451ac", "2985fe27", "015aaa33"],
  "core/activityRuns.js": ["f29d1759", "89faa737", "a957beb5", "f978a958", "9f1ee44b", "50de0387", "bd1066b4", "94714023"],
  "core/adoption.js": ["350b90d5", "9e535f4b", "15adf2ef", "7eacd8c0", "fb946020", "b6130cb8", "ce729fed", "bb90597e"],
  "core/agentDefaults.js": ["90e586c3", "74d84d7d", "b0ba3029", "95d594a7", "0b83ef67", "7c5f41ab", "6f8e048d", "99107fcd"],
  // #1006 secret draft service forwards only secrets.create/secrets.revoke;
  // cached capability rendering does not widen the transport contract.
  // #1099: Cache-only environment scope and composer preselection; existing create/revoke/post dispatch remains in its services.
  // #1111: consume the settings secret intent after the initial stand; RPC dispatch unchanged.
  // #1111: skip environment-secret observation without a metadata service; RPC dispatch unchanged.
  // #1199: Keep the cache-painted chat landing through layout changes; transport consumers are unchanged.
  // #1471: The rail stages thread posts and preserves editor text in the cache and composer.
  // #1586: Repaint a refused option reply from the thread cache using the existing post route.
  // #205: Compact at menus read the harness-default capability; RPC dispatch is unchanged.
  // #1793: Repaint chat headers from the cached project list without changing RPC dispatch.
  // #260: Failed-message actions call the chat controller and focus the composer; no new RPC method.
  // #245: A named agent is awaited through the existing roster and feed refreshes; no new RPC method.
  // #261: The composer, activity pill and voice recipient read cached state; sends keep the existing post route.
  // #284: The combined rail also paints the cached start error; the merge adds no RPC method or producer.
  // #289: The combined rail also paints the cached Secrets panel before the roster read (#1817); no new RPC method or producer.
  // #296: agent.remove keeps its params; its answer also drops the locally kept agent. The awaited composer sends nothing.
  // #220: the model settings say when they open; no new RPC method.
  // #356: Merges the older-page walk (#328) with the cache-scope guards and draft ranges; no new RPC method or producer.
  // #1884: The toolbar and the agent rail share the device chip renderer.
  // #324: the rail reads the page's own hash under an open Device dialog; no RPC edge changed.
  // #368: a pressed history check sends the same older thread.page read; one checking flag passes the cached no-more-items test. No new RPC method or parameter.
  // #418: a send notes where the composer stood and its painted row moves from there. The submission and thread.post keep
  // their arguments; no RPC, alias or producer edge changes.
  // #425: the rail mounts the alert panel, counts alerts in its bubbles and adds level to agent.add; level picks go through levelChanges.js.
  // #463: a press gathers every digest its folded group covers, and hidden activity is not counted. Each read is the same
  // thread.activity call with the same arguments; no RPC, alias or producer edge changes.
  // #448: the agents overview and its cache reads are gone; no RPC method, parameter or producer changes.
  // #462: the rail reads where the reader's messages are and pages to a pressed marker; thread.page keeps its route.
  // #538: an alert's button goes to its message through the markers' jump; no RPC, parameter or producer changes.
  // #568: reads the project's badge from the cached feed to draw it; RPC calls are unchanged.
  // #581: reads the composer's caret through a shared helper; RPC calls are unchanged.
  // #575: the notification level moved from the … menu to the header's shared bell; RPC calls are unchanged.
  // #582: an attachment can be read past the cache or only its start; thread.attachment keeps its method and arguments.
  // #692: pass the thread identity to answer rows and reuse the existing message jump. RPC calls are unchanged.
  // #724: The shared pill replaces rail count markup and amber canvas ink. No RPC or producer changes.
  // #736: omit the extra project chip when the bar links the project. No RPC or producer changes.
  // #2172: attachment previews and saves keep the conversation they were drawn from; thread.attachment is unchanged.
  // #889: secret status and reply excerpts use cached metadata. No RPC or producer changes.
  // #896: detail switches share the existing local UI record. Compact jumps reveal cached rows. RPCs are unchanged.
  // #2200: the focused agent's two task lists register with the existing scoped sync; no RPC edge changes here.
  // #2241: first send and creation retry read the cache route without waiting for a roster. RPC methods and parameters are unchanged.
  "core/agentRail.js": ["9e09c39f", "86dbc06d", "c2fa4080", "88514a99", "6a4df112", "6252378d", "804d2d05", "9d4bc22e"],
  // #368: a page that found nothing earlier also records its floor in the cache; thread.page and its params are unchanged.
  // #462: olderPage takes an optional page limit; thread.page is unchanged.
  "core/agentRailContext.js": ["17c72509", "85487d33", "90534ec7", "2141701e", "c9982d44", "122c1d36", "e9f13f5d", "95c2eb51"],
  "core/agentRolesPanel.js": ["98b787da", "e36500e8", "e7b81703", "fb69fd36", "d8047c72", "db6be7a1", "849b6d3a", "d6e7f6aa"],
  // #261: category order and the Todos label only; the storage producer is unchanged.
  "core/agentSurfacesModel.js": ["555c2aef", "fa2a3f77", "8f26a8b3", "d77a88a3", "802f5e9d", "ae4585ab", "a9a0623b", "413bb4ec"],
  // #205: Validate the harness_default value and refuse it locally on older bridges; the gated methods are unchanged.
  "core/bridgeApi/v1/compactionParams.js": ["9c2576a7", "a018eb27", "39bb320a", "61974f89", "350af093", "a3cc7df1", "3f630e38", "121f666d"],
  // #1099: Explicit environment feature flag added; adapter method dispatch is unchanged.
  // #1224: sub-task support record and top-level board; no new resources.
  // #1290: recognize the older-peer unsupported_feature error code.
  // #205: compaction.harnessDefault is a capability passed to the local write check; adapter dispatch is unchanged.
  // #1911: The unread voice.duplex capability is gone; adapter dispatch is unchanged.
  // #410: project.library_changed is a push event; no request added.
  // #423: alerts.changed is a push event; no request added.
  // #462: threads.userMessages capability added; adapter dispatch is unchanged.
  // #1978: adds refusedByBridge, which reads a thrown error; no method.
  // #2131: parse the project worker surface capability from the device greeting.
  // #929: The greeting advertises connections.setup as a capability.
  "core/bridgeApi/v1/index.js": ["6c2bae57", "da5d69fc", "175ea077", "ded051ad", "66f74977", "20d89899", "9a474e60", "1ea5ed84"],
  // #689: transcription is excluded from durable writes.
  "core/bridgeApi/v1/writeMethods.js": ["f9487202", "2dba46f0", "6d28fb82", "33b5380e", "a1b35892", "b75da9ac", "f0f457a0", "ffa105fe"],
  "core/bridgeEpoch.js": ["e04a0a11", "6535b020", "abcac20c", "972a554f", "8d51fbb9", "6ef07fd8", "16062ed0", "9cd4d213"],
  "core/bridgeUpdatePanel.js": ["f9b19cc7", "4abdfc5a", "d159194d", "49ee91ed", "d39ab2e7", "15a6a80f", "0cb51530", "623ca8e5"],
  "core/bridgeUpdates.js": ["7ab4b32a", "b965bb61", "7ab35b90", "8c80845d", "6416862f", "75d5876a", "6706dcc5", "79c06beb"],
  // #997 runtime-board cacheSync.js:754,783,1978: existing board.list also refreshes only runtime collections; durable scope/tip writers stay gated, no new method.
  // #1157: existing scoped thread and terminal reads catch up after coverage lands.
  // #1485: the existing board.list refresh also checks cached running project
  // workers via literal agent.list with include_project_workers. Both roster
  // paths use entity_id or run_id. The new background read only updates runtime fields.
  // #1622: foreground recovery uses the existing agent.list for watched project workers.
  // #1627: foreground recovery and coalesced owner pushes use that same read for
  // all held workers. The request and selector are unchanged. Cache admission
  // fences newer pushes and rechecks project-worker support.
  // #2131: the same agent.list uses the device-gated roster parameters and can clear stale detail.
  // #2172: a picture, sound or video is refreshed over one asset GET where the session has it; fs.read is unchanged.
  "core/cacheSync.js": ["cd88b7cc", "34af19ba", "bd959ab9", "7e420bf1", "fad83eb1", "d995f7d8", "73928b63", "c4503506"],
  // #997 runtime-board captureDecisionView.js:142: branch choices join cached runtime run bodies; existing RPC and mutation dispatch unchanged.
  "core/captureDecisionView.js": ["3d8ed7bc", "b3bcc45f", "1950aa40", "ad7abb36", "c06a51a3", "350452e1", "65fbf7e4", "a24bbca7"],
  // #997 changeEvents.js:832: pass the accepted greeting version with existing compaction invalidation reads; no new RPC method.
  // #1065: concrete hello gates cached capability evidence; greeting refusal still disarms. RPC edges are unchanged.
  // #1099: Default environment secret flag is false; event dispatch is unchanged.
  // #1157: prioritization, retries and recovery use the existing change subscription resources.
  // #1224: sub-task support record and top-level board; no new resources.
  // #1372: HTTPS timeouts reschedule the existing subscription diff for the
  // current opening. Subscribe/unsubscribe dispatch and push producers stay fixed.
  // #1550 Retry timers reschedule the existing changes.subscribe and changes.unsubscribe calls.
  // #205: The harness-default capability starts false; event dispatch is unchanged.
  // #275: Keeps the methods a greeting names for cached device reads; event dispatch is unchanged.
  // #1911: The unread voice default is gone; event dispatch is unchanged.
  // #410: project.library_changed goes to the project pages; no request added.
  // #425: alerts.changed is a push event routed to the alert cache; no request added.
  // #462: the userMessages capability starts off; no request added.
  // #2131: the project worker surface capability also defaults off before a greeting.
  // #929: Unconfirmed greetings default to setup disabled.
  "core/changeEvents.js": ["2ab6ace3", "09344f07", "ea2adaf3", "3495cf33", "afc2f6f6", "c63a2e24", "25d921e3", "9c46bb0f"],
  "core/changesComments.js": ["c72eb5a2", "95c0ad60", "5b62d33f", "136e37ee", "31336097", "16f707e2", "41524d14", "0248b8db"],
  "core/changesModel.js": ["1a2a1485", "24c755c4", "706c0111", "981a4765", "2cc7236e", "4ff87fce", "4a7640ba", "13a75672"],
  "core/changesReview.js": ["8fc87534", "be93ad93", "fdebcc16", "5ab4a289", "f7a0fe4f", "0b8f209a", "f1dae4e1", "c6472a68"],
  "core/chatChoiceController.js": ["1c505eec", "38114b55", "d7083e7c", "37362954", "b469ed8b", "5cb0e8b0", "e535e7fb", "6a7f99b2"],
  // #1471: Recovery reuses thread.post and the greeting-selected thread.operation ledger.
  // #260: Retry takes its queue place on the press and rewrites the cached row; thread.post, thread.operation and thread.dismiss_failed are unchanged.
  // #261: A recording sends beside the unsent words, which stay in the draft; thread.post arguments and dispatch are unchanged.
  // #296: draft joining and local delivery flags only; request methods and params are unchanged.
  // #295 copies an unconfirmed recording locally. Voice instructions preserve the composer draft.
  // #448: only what the agents overview used is gone; no RPC, alias or producer edge changes.
  "core/chatRepository.js": ["758ba0f7", "9c83fe3e", "5e8a657d", "80a5c7a8", "b78ae30f", "f1f2b04f", "e5eda4cb", "fd6b2cf1"],
  // #481: the remembered code wrap choice; no bridge call.
  "core/codeWrap.js": ["c7c45d5f", "f5fd772f", "34b3c27d", "fa2a96e5", "c5a85bad", "af2321d9", "61a85b48", "371cbf21"],
  // #997 compactionCache.js:57: use captured version authority without importing connection state into cache helpers.
  "core/compactionCache.js": ["a09f32a9", "884c0b23", "54ab1833", "d915a2a4", "84abd922", "a720ffca", "c2c4b5f8", "cf4dab81"],
  // #997 runtime-board compose.js:236: branch options join scoped cached runs; producer method maps and RPC arguments unchanged.
  "core/compose.js": ["04ba4233", "c03d8a65", "2fb7e1a0", "33dd7876", "b9eebdbe", "8f295ce8", "d3407278", "65247a74"],
  // #997 runtime-board composeView.js:274: branch choices use cached runtime runs; RPC and mutation dispatch unchanged.
  "core/composeView.js": ["3108ed41", "67fa3fa4", "dbda24f5", "bc81dd30", "772f2d1e", "5e0169fc", "293f6eba", "aae27b24"],
  // #275: Paints cached readings; device.metrics appears only as the name asked of cached support.
  // 609270510 dropped the overview link's title attribute; markup only.
  // #958: Display the connection hostname on the label. No change to device.metrics or RPC dispatch.
  "core/connectionMenuRows.js": ["e9b70dc1", "8395dc84", "e4fd945e", "f6b4c723", "e6a0fda8", "2250d0eb", "7dc50acc", "f1893633"],
  "core/consoleModel.js": ["4feba529", "663ba471", "6fe6e2a1", "3eb66e5c", "815545f8", "f70a5b48", "a6248d75", "94d9ed20"],
  // #205: The harness-default row writes through the existing conversation.settings call.
  "core/conversationCompaction.js": ["b124dd35", "eff51835", "4b8fe74c", "689ec466", "66f9c128", "58770a4a", "ee1b42a7", "a5ab4294"],
  "core/defaultHarness.js": ["2ae52fbb", "a5e2274a", "60b84418", "38991f94", "b2db95b2", "e637e9e3", "d1790b70", "9660e70f"],
  // #1006 held secret posts use the current session safely because thread.post
  // deduplicates the preserved operation_id; the dispatch methods are unchanged.
  // #1026 greeted epoch projection changes no RPC/producer aliases or assignment edges.
  "core/deviceContexts.js": ["51e264b3", "83e86193", "4d7db36e", "f795462f", "2b489991", "6a498d2e", "98ef412a", "d2784ead"],
  "core/diffSort.js": ["9ef743b8", "16f0a5ae", "1d9ec36a", "455f0e76", "c04a0902", "8deca6c7", "70acd150", "dbe96ac6"],
  // #929: The dialog passes owner actions to the setup callback.
  // #967: Only the privacy message changed. Setup actions and payloads are unchanged.
  "core/directHttpsEditor.js": ["17289619", "310210e2", "9e4f30fd", "e02a08c6", "6fc3538d", "52044954", "c1209127", "714169ff"],
  // #402: the navigation stands in the header and collapses into a menu. DOM, focus and keyboard only; it calls no RPC method.
  // #410: tabs the project's own pages add, and the keyboard's place when one leaves; no RPC edge.
  // #425: tab counts can show alerts; no RPC edge changed.
  // #724: The Tasks tab and its menu trigger paint the same cached counts. No RPC or producer changes.
  "core/directoryRail.js": ["61b81607", "f5c859b8", "429a82f3", "2363cf52", "ba14b5fe", "0a865d66", "87e860fd", "b1e6adb5"],
  // #304: git.diff keeps its params; an answer marked ambiguous is held as no patch.
  "core/fileDiffs.js": ["5ed0d640", "97801137", "ca09160d", "4dab9dfb", "961e0e4d", "02730ef2", "3eeaf549", "613ec5cc"],
  // #353: the finished blob is saved through the shared attachment helper; both fs.read calls and their params are unchanged.
  // #2175: Gets the scoped stream and optional desktop saver. The legacy fs.read parameters are unchanged.
  "core/fileDownload.js": ["e50b93a9", "d7db375f", "69947bcc", "5b820b25", "3f7ca205", "07e95ce1", "73793019", "28936a8a"],
  // #860 routes panel drops into the existing scoped upload queue. Folder
  // creation still calls NEW_ENTRIES[kind].method using the same root scope.
  "core/filesUploadActions.js": ["5de35213", "7fcf9b6a", "9b2f6f96", "7486ebdd", "6011faac", "7f873da2", "7294c2ed", "c10ed4b6"],
  "core/filesUploads.js": ["8ecd507d", "ad8f18a5", "38d6c2aa", "e24d93e4", "002fe019", "9641705b", "bdc37659", "3daf8f02"],
  "core/fileUploadRpc.js": ["f1b933eb", "85c8ad14", "e04eee51", "2944a94e", "8cb30c6d", "49fcc384", "486f46ac", "ebd3b036"],
  "core/fileUploads.js": ["34419876", "90fef159", "91d12ab0", "170e50c4", "c2e606ca", "6548c037", "4f7bfa48", "5b0d53f9"],
  "core/fileUploadsModel.js": ["7da52819", "80d79279", "675bcd7a", "631c8d99", "231cf8cc", "0d97a7c4", "6083ff04", "eee89c4b"],
  // #1052 retry review: current-attempt pending/error state accompanies the same mapped project.list read.
  "core/environmentSettingsProjects.js": ["c9ca19e3", "8688e54f", "6e1b3396", "11a2c633", "08562858", "7da1d02a", "558a00e3", "84b1ebf8"],
  "core/githubRepos.js": ["4526fb16", "bfe42e0f", "57b963ea", "fe623873", "0fe9ccce", "521ecc83", "b9117e59", "af64462f"],
  // #304: file rows come from one list builder; no RPC change.
  "core/gitPane.js": ["fce28f31", "deb53fdd", "3631772f", "d17d682c", "8bd69922", "f5fbe941", "e2aad4f5", "f6464cbd"],
  // #1169: existing opening and stream routes retain their bindings during bounded teardown and resume.
  // #1550 Renewal retries PATCH on the same session before its existing grant expires.
  // #2172: adds the authorized asset GET, which carries no RPC.
  // #963 keeps the existing session PATCH and resource routes through issuer outages.
  "core/httpBrowserEndpoint.js": ["6e010657", "21cd4085", "fd7b3ff9", "cdc2b9cb", "9e749ee6", "7a724742", "f21547ed", "5086fa80"],
  "core/httpDesktopTerminal.js": ["277a35a7", "2bdcd770", "0e5542b3", "72b60d3d", "ef6ada3b", "02b9d77e", "44ca1e00", "adab6cfc"],
  // #1180: HTTPS-only terminal compatibility gates carrier selection.
  // #1286: Admit old openings and dispatch detail only when the named resource is mounted.
  // #1550 Only session.hello retries through wireCall on the same opening and route.
  // #241: device_metrics joins the operations an older opening may omit; dispatch is unchanged.
  // #276: metrics history, project activity and disk use join the operations an older opening may omit; dispatch is unchanged.
  // #344 adds optional snooze operations. The Voice Opening gates tool definitions on support.
  // #1909: one-voice-at-a-time moved to soleVoice.js; resources are unchanged.
  // #410: the library reads join the operations an older opening may omit; dispatch is unchanged.
  // #425: the Opening may omit the five alert and level operations; no request added.
  // #462: thread.user_messages joins the paged thread reads.
  // #556: an older opening may omit the five transcription operations; dispatch is unchanged.
  // #557: and the four that install its engine; dispatch is unchanged.
  // #689: Earlier openings can omit the four live transcription methods.
  // #2172: opens the asset reads of one opening; RPC dispatch is unchanged.
  // #2175: Shares Opening lifetime with desktop asset IPC. RPC dispatch and operation IDs are unchanged.
  // #950: Edit agent delegates icon saves to the icon cache. Its direct call remains agent.rename.
  "core/editAgent.js": ["e331bf83", "1c091133", "160d3a92", "9225f2e0", "5f403b45", "79c51f8a", "7d3bfb25", "aae0bffb"],
  // #928: older bridges may omit connections_setup from the opening. Dispatch is unchanged.
  // #950: the device icon cache uses icon.list, icon.read and icon.set.
  "core/identityIcons.js": ["a41b4f52", "6a2cd61c", "bf488fb8", "55783ae8", "640b0bc2", "08b1268d", "1b612c77", "9334956c"],
  "core/httpSession.js": ["cc9578cd", "0b2911d7", "8bb08295", "fcc05de9", "a71cf4c6", "f69bbb47", "4e2827e6", "182b3caa"],
  "core/httpSse.js": ["c21c373b", "04b13d0a", "d9f61828", "4aaaefc9", "844a4cf6", "7bba7645", "a14eb608", "a3f483a3"],
  // #929: Cached support for connections.setup gates the editor.
  // #967: The picker renders each disclosure inside its card. No RPC or setup gating changes.
  // #968: Automatic saves its restriction through the existing picker. No new RPC or change to connections.setup.
  // #1012: Clarify the encrypted-only note. No change to connection selection or RPCs.
  "core/httpTransportControls.js": ["f23cefcb", "7c9ec62f", "294a8f8a", "e8ac9837", "de78cbe7", "1a7f8d3f", "23d2463b", "7ffda51d"],
  // #929: Challenge, sealed submit and poll all use the mapped connections.setup method.
  "directHttpsSetup.js": ["de3d4b50", "71455cec", "cb6f3084", "092dc50f", "9bdefbfb", "42aead05", "4e160919", "21f3de68"],
  // #245: The agent draft leaves local storage while its create runs. The RPC caller and verbs are unchanged.
  // #272: The modal claims each create and its destination in local storage before sending it. Its draft slot and Start over change local storage only. creationCall still binds the selected device.
  // #283: other-draft list and local draft store wiring only; no request changed.
  // #952: Picker rendering only. Creation still uses the selected device.
  "core/inboxCreate.js": ["2e369874", "c1af7386", "6035574a", "e496c649", "88de8bec", "8bbb0d72", "6c37a472", "7cf9bec3"],
  // #272: workspace.create moved to inboxCreateWorkspace.js; both ensure verbs and agent.add are unchanged. An agent.add answer without an id counts as uncertain.
  // #296: keeps agent.add's answer in memory; the request is unchanged.
  // #425: adds level to agent.add; dispatch is unchanged.
  "core/inboxCreateAgent.js": ["9f7397c8", "77e6305c", "610006f0", "9cc22d54", "78b53fd1", "24a25b3d", "b2dacaa3", "8f02cd5a"],
  // #410: hands the composer the words a page's request opens on; tasks.create is unchanged.
  "core/inboxCreateTaskPanel.js": ["072a59ce", "c45c75f4", "ab8b7324", "093b6467", "4cca0942", "145c09d7", "b1ced60d", "92ef52ef"],
  // #272: Sends workspace.create once under its saved operation id, then reads the durable write service.
  // #952: Recovery now names the Workspace menu. The workspace request is unchanged.
  "core/inboxCreateWorkspace.js": ["b8b963bd", "3d82a790", "5cdbd6c2", "12976833", "3b430bc1", "2253a354", "34bff41f", "aca5377a"],
  // #1310: cached account presence drives rail marks. The action caller keeps its existing dispatch.
  // #220: an opened model picker reaches its machine's catalog; no new RPC method.
  "core/inboxDevices.js": ["bc76d4f5", "c78f619a", "14e21776", "1a4b1ec8", "4b1b7d8c", "3f7d77f1", "40465954", "2720731c"],
  // #345: the Inbox row menu. Each verb names its method literally: task writes go through
  // dispatchTaskAction and agent writes through verbCall.
  // #425: level picks go through levelChanges.js; other call sites are unchanged.
  // #2040: moving a task goes through taskStatusMove.js, shared with voice; the verbs and their methods are unchanged.
  // #948: the device-scoped pin setter calls conversation.set_inbox_pin or tasks.set_inbox_pin.
  "core/inboxPin.js": ["e676b540", "6e3f96f1", "037cdf57", "0de66b39", "1db24f15", "0ef8cb04", "83223842", "0ef0db28"],
  "core/inboxRowActions.js": ["f2e93577", "5bc6730a", "d46e296c", "8baa6390", "d39aa79c", "1998daa9", "77ad6828", "9051d38c"],
  "core/inboxSeen.js": ["efce0d4c", "1c99ac46", "4b81c265", "b7f8c61d", "88d28728", "21b450b3", "d22ecf60", "0e8a5456"],
  // #345: tasks.watch and tasks.unwatch from an Inbox row, moved from inboxView.js.
  "core/inboxTaskWatch.js": ["89d40db7", "a56234cb", "629491bc", "e809ae7c", "7789c6ed", "837e47c2", "ef65748e", "f9ea06b8"],
  // #997 runtime-board inboxView.js:193,206,320: scoped pending display and cached branch choices; existing RPC and mutation dispatch unchanged.
  // #1051: cached environment identity and wizard entry points; existing RPC methods, producers and assignment edges are unchanged.
  // #1205: Keep focus on project controls when blocks move.
  // #1215 inboxView.js chatInBlock: the head Chat button reuses openEntry (markSeen + navigation); no RPC or mutation dispatch.
  // #1310: redraw from the device cache readback with the existing RPC call sites.
  // #206: the project menu hands its choice back as a DOM event to the same four actions; RPC call sites and assignment edges are unchanged.
  // #254: read an omitted watched in the unwatch reply as off; RPC call sites and params are unchanged.
  // #234: the device filter is a list. creationDevice() names a creation target only when one device is chosen, as the same string or null the editors took before.
  // #234: mountInboxSearch replaces openJumpFrom. Search reads cached rows and opens results through openConversation or navigation; tasks.unwatch, entity.dismiss and branch.finish call sites are unchanged.
  // #345: task watch writes moved to inboxTaskWatch.js and the row menu to inboxRowActions.js; the remaining call sites are unchanged.
  // #403: openProjectWorkspaces opens the Workspaces settings section through projectWorkspacesRoute. Navigation only; RPC call sites and params are unchanged.
  // #425: redraws from the alert cache; no RPC edge changed.
  // #647 inboxView.js: openProjectPage goes to the project's own page through the toolbar's projectReturnTarget; no RPC or mutation dispatch.
  // #2033: updates nobody asked for are drawn together through updatePace; no RPC or mutation dispatch.
  // #728: only the grouping control's location in a comment changed.
  "core/inboxView.js": ["db70925e", "ed206c1d", "3d423eae", "79a017ab", "5eb3582f", "a8101453", "9f4734fb", "9f2a226f"],
  // #1065: isolation readers follow the settings opening lifetime; RPC methods and parameter producers are unchanged.
  // #179: hands the mounted device's caller to the Rift install panel; no new method or dispatch.
  "core/isolation.js": ["39c6b693", "f7f89bca", "6885c5da", "eae72e22", "4be5c70a", "65f9bcda", "8f7c4def", "adde7646"],
  "core/markdownFences.js": ["c4fb8548", "aa8a4d7c", "aa46c9a5", "0635ead8", "1e305deb", "9f9fdb70", "f463dcc2", "09793655"],
  // #220: models.list is also asked on a reconnect and a picker open; the method, its params and its dispatch are unchanged.
  "core/modelCatalog.js": ["a8b9c3e3", "50f978e0", "e654da56", "a5ca6fcb", "c1afd40f", "f4edd8a3", "ce0f5a36", "c4472171"],
  // #234: byVisitTime and destinationIdentity are imported from navigationVisitModel.js, which the picker model re-exported before; no other line changed.
  "core/navigationVisits.js": ["e822648f", "e5473bed", "0039a13f", "090ddad5", "8e6a878a", "23ca508c", "e5bf3278", "169a455a"],
  "core/optimistic.js": ["4dd39069", "f4e37b0b", "7c86f0b6", "60e92772", "8ab66d0d", "02ca7402", "274ed3ae", "4e46b59e"],
  "core/pathProbe.js": ["1518fd69", "692eec10", "f8018014", "c81c6ee1", "4edda84e", "efee05d6", "472437de", "73c96fea"],
  "core/peerIceQueue.js": ["0cd05f87", "5def0e05", "b95fd35a", "3498571e", "7a93f83e", "8da1d594", "8022f75f", "0870be3b"],
  // #1909: a lazy voice DataChannel outside the RPC carriers; signaling calls are unchanged.
  // #2176: the app carrier can open the negotiated asset channel after hello.
  // #897: renewal reuses rtc.offer, rtc.ice and the existing ping probe. The sign-in handle and candidate fragment are payload fields.
  "core/peerLink.js": ["418f53c0", "10452c13", "e5e6cd52", "cf67dda3", "50a4f6ac", "7b164ba9", "8d4d37d8", "0c5007ff"],
  // #997 projectAgentsCache.js:57: load runtime authority only for Web Locks reads; live callbacks fence upgrades without import side effects.
  // #2131: gate agent.list detail on the current greeting and preserve the compact legacy read.
  "core/projectAgentsCache.js": ["df092d26", "8fdabdd1", "668840f8", "93c32b41", "b6767aca", "8a31e047", "37a5ab43", "22b0a7b9"],
  // #568: the heading draws the robot again; its reads and writes are unchanged.
  // #960 also reads settings.get on first use of New project, on its selected device.
  "core/projectAgentSetting.js": ["6499356e", "869804f2", "299a10b9", "761a6a63", "8e681351", "4096beca", "f10e5b57", "6a3be397"],
  "core/projectChangesRpc.js": ["020abec6", "697edb8d", "592efe8d", "48bfb254", "3a8b2d07", "d7bcbac4", "31dcfd9f", "d107f0c1"],
  // #832: fold changes stay local. Removal filters the captured source roster only when it contains the closing shell.
  "core/projectConsole.js": ["bc3850f7", "9bdb85d7", "e1170937", "cfb606b6", "b8e4ba7b", "77f8b6de", "26fe2c87", "7c8836a0"],
  // #697 reads project.delete_preview or the legacy workspace.list. The saved project.delete stays in settingsDeletion.
  "core/projectDeletion.js": ["90479e83", "b4b14277", "92c088df", "0bab5f30", "e23ed0aa", "7c404c5d", "38ea0112", "2e85346b"],
  // #277: calls the reading function its view hands it; names no method.
  "core/projectDetails/keepFresh.js": ["ab4d2a37", "430879a4", "a940d8c3", "8205efc3", "fef75f14", "f4c5528c", "36f018e7", "5a2ca9b8"],
  // #277: every ask() names its method literally and passes it unchanged to one context.rpc. The support check before it sends nothing.
  // #410: ask() and its support check moved to core/projectRecords.js unchanged.
  "core/projectDetails/records.js": ["56869ed4", "44f7e932", "1d9bbd11", "8a50415c", "5897d3e5", "53c3bd7d", "82cddd93", "e80bbc9c"],
  "core/projectFilesRpc.js": ["e84ae7b7", "ceffb0cc", "7ff4c6cd", "cfc0c05f", "13a0d831", "079f3b3e", "5dae2e56", "ce4686ac"],
  // #721: the app selects the folder and calls only fs.read, fs.tree, fs.createFile and fs.write.
  "core/projectPages/files.js": ["787330cb", "7fa3e846", "456c2876", "8cea969c", "de4e6567", "e9f01cde", "41ccbcb2", "99604329"],
  // #410: a page's own API. These names never reach the bridge.
  // #1957: whether the page was pressed is now a question with a later answer; the methods are unchanged.
  // #721: the four files.* names are local to the page port, like assets.* and requests.open.
  "core/projectPages/methods.js": ["103c9e26", "577f9f74", "9a3198cf", "f66d36fb", "1fe04df8", "0256e834", "cd6b576f", "695a34b8"],
  // #410: reads the library, a page and an asset's bytes through ask(), each method a literal.
  "core/projectPages/records.js": ["ca439302", "9a170be1", "c177d102", "db83ae29", "e66250f1", "6521f433", "bdd7d82c", "f87a4b41"],
  // #721: the fallback filename is local to View code.
  "core/projectPages/toolbar.js": ["ee71ded2", "43d1fab2", "ace56f53", "79e9764f", "3b46e3c0", "c9f07fac", "71f6a73a", "e8ba458f"],
  // #410: ask() sends the literal its caller names, once the device is known to have it.
  "core/projectRecords.js": ["c3a366db", "f5b57d95", "414922de", "ac5d37f0", "b5fd8353", "542c5195", "d11f3aff", "4ac5699b"],
  "core/projectTerminalRpc.js": ["b391c6dc", "aa385e26", "aadfb8b8", "f6ef5cc9", "9a8e7a79", "d9d757bb", "cdd1356c", "867cadea"],
  "core/pushKeySync.js": ["9c4a13ad", "28d06984", "f41e9569", "4d10c2a2", "3bc8bdc9", "e7abf450", "dccba048", "c536464d"],
  "core/railMode.js": ["78ae72b1", "f4196489", "fd2fde81", "d16d1745", "c3ea1bd6", "daea6653", "20c54bbc", "e9a29eb1"],
  // #997 readStateRepair.js:96: decimal read repair retains existing board.list and project-roster confirmation methods.
  "core/readStateRepair.js": ["c374e7a6", "23e8215a", "1c4a16b5", "337a4bf2", "32babbcc", "246bfc57", "68c3cdfc", "5e916be7"],
  "core/revisionBodies.js": ["60606411", "ec3a6f2c", "7c923581", "f22c39cd", "43dd8a04", "69ff5c40", "e4e490cb", "e3119193"],
  // #897: The terminal passes the renewal flag and abort signal to the issuer fetch. Signaling still uses session.rawCall.
  "core/rtcTerminalLink.js": ["ac1ced87", "69f12fee", "8d817dba", "b749a032", "c4c07aa1", "2f68575d", "10bd5f6d", "1ef730e2"],
  // #1065: project replies share the atomic identity-preserving writer; dispatch and acceptance fences are unchanged.
  // #205: The harness-default button writes through settings.set, project.set_compaction or workspace.set_compaction, as before.
  "core/scopedCompactionEditor.js": ["31fad180", "f1c72e3d", "81a06f05", "c00c7aca", "46d05eaa", "7f62ab70", "eddd83e0", "ac8b119d"],
  "core/scopedProjectColumns.js": ["050be4f1", "7bc93888", "92cfb0a6", "eec46373", "f5b4c3f8", "22bbd079", "a8a0081b", "cf9db94a"],
  // #997 scopedSyncDiagnostics.js:4: device is a closed diagnostic label, never a resource selector.
  "core/scopedSyncDiagnostics.js": ["6cc8fdb6", "b09c4e34", "fe7d1304", "b21f55d1", "28d9740b", "71c566cd", "db179dcd", "ef3bd1bf"],
  // #1202: device snapshot continuations use the existing sync.snapshot limit parameter.
  "core/scopedSyncEngine.js": ["6b20fb08", "e0628a03", "b0a6cb4e", "471bb4ba", "61abbd3f", "c3182e74", "291079ca", "309994dc"],
  // #1005: staged-secret draft metadata and cache reads use explicit secrets.* methods.
  // #1006 stage/revoke are the two finite methods forwarded by agentRail's
  // reviewed secret draft dispatcher; unavailable live capability rejects.
  // #1099: Environment create keeps StageContext; revoke/reconciliation use environment selectors on existing methods.
  "core/secretDrafts.js": ["24abfc65", "599e1212", "7823f59a", "f50a8b8e", "d0644286", "48f58e40", "788e1930", "4d0ec53d"],
  // #1099: Existing secrets.list gains environment selector/inherited opt-in and cache keys; no new verb.
  // #1108: complete list publication and cache-owned expiry; existing secrets.list method/selectors only.
  // #1108 re-review: atomic acknowledged writes and strict snapshot validation; secrets.list dispatch unchanged.
  "core/secretMetadataCache.js": ["3d8c9c1f", "d80b8938", "b26efb8d", "984e4a9c", "6f678198", "e7d4253f", "db3286bb", "56c2c0d4"],
  "core/secretManagementSupport.js": ["eac2ffbc", "c7c50c15", "5d491126", "baf5bed3", "b10deb00", "d72ccd6c", "d231f7f4", "02e1ee07"],
  // #1334 calls existing scoped audit and safety-revoke resources; inventory reads stay in the management cache.
  "core/secretInventoryAudit.js": ["f2604faa", "dd9a7ffe", "f359ee25", "258cd866", "3ce5fe81", "7f1ca91d", "00299c69", "560cc704"],
  "core/secretEditOperations.js": ["083fb733", "4e8df36a", "58e54f4a", "2c440703", "219e8534", "16a1fff0", "3148300e", "d46d019e"],
  "core/secretInventoryPanel.js": ["754988dc", "92e411f4", "631e1d9f", "98fcc606", "b61ad61d", "4caf8f3e", "61960eb3", "fb5400f0"],
  "core/secretManagementCache.js": ["d59b92b1", "24ecdf86", "14a58cd6", "e3d6b8e3", "335a5554", "3a292f05", "39d64ac1", "592c3f51"],
  "core/taskSecretSupport.js": ["dca1bccb", "c9393414", "4ced27a9", "d2be39ff", "7b08b298", "f55390af", "f36a0b29", "caaa4d59"],
  // #1289: the task page uses existing audit and revoke resources with the task selector.
  "core/taskSecretAudit.js": ["c39132ab", "6aca052f", "884dd92c", "958256ac", "1b80509e", "fd112924", "3a514b4b", "9c41858d"],
  // #1288: metadata-only composer journal and existing task receipt endpoints.
  // #367: taskCommentSecrets.js mounts this form for both comment boxes. It names no method and makes no call:
  // it hands state.callRpc on unwrapped, and target "comment" dispatches tasks.comment here.
  "core/taskSecretForm.js": ["16fff52c", "a75a1a58", "3aa08d65", "b5e251e5", "41a4ee1c", "83a65b0c", "7211ad49", "08bb99d9"],
  "core/taskSecretSubmission.js": ["2e787bb5", "823c2674", "32850b60", "6b2d3a39", "21ece0ff", "98b6b9e6", "c1b2c5a9", "72bf34c2"],
  "core/taskSecretRevocation.js": ["86589835", "2a043f37", "e1800035", "f40e5bc5", "31ec25b3", "07a5d84c", "b65c9721", "82dc7c15"],
  "core/taskSecretDrafts.js": ["e12799df", "d1c00ac5", "5a6e3e6b", "6bbcaea2", "f41187ec", "146e94c2", "feb6e49b", "6a0a56f2"],
  // #205: The local compaction check also receives the harness-default capability; adapter.call is unchanged.
  // #1909: voice over the peer's own channel; no RPC method or push is involved.
  // #2176: the accepted hello configures the asset lane without extra RPC calls.
  // #897: Reattaching signaling checks the negotiated renewal flag. RPC dispatch and the ping probe are unchanged.
  "core/session.js": ["9051eb72", "710c76b5", "0dccf671", "8ff6ed0a", "fb34b2b3", "ecee68da", "f9351b03", "99bf19ac"],
  // #1943: reads rtc.diagnostics before the greeting, like rtc.ice; RPC call sites are unchanged.
  "core/sessionRpc.js": ["ffc737e4", "27f6558b", "ee7eea74", "7fba11b9", "3865eef3", "8463622c", "773b711c", "8b7f0b40"],
  "core/sessionSwitch.js": ["dc232a71", "5b006195", "d7910b8e", "8c59e611", "a36dd264", "8bbcfcc8", "0d8739f3", "371accc7"],
  // #1099: Cache-only settings intent opens the coordinator composer; no new RPC or method producer.
  // #405: showChatWhenStood holds a route hash and a local callback until that page stands, then reveals its chat.
  // The rail mount, its context.rpc callers and project.ensure_conversation keep their arguments; no RPC, alias or producer edge changes.
  // #448: the overview place is gone, an awaited chat may be the page's usual one, and the rail says whether an agent is open. No RPC, alias or producer edge changes.
  // #2023: voice asks how much of the page the console takes, read from the page; no RPC, alias or producer edge changes.
  "core/shell.js": ["89fe73cd", "24242cb4", "8e2d4088", "8e42e2d5", "16000579", "c90d586b", "6181c3c5", "1bdd3757"],
  // #1003: bounded secret metadata reads use the shared SQL admission lane.
  // #1286: The new detail read uses the existing SQL credit pool.
  // #424: alerts.list takes a SQL read credit.
  // #462: thread.user_messages takes a SQL read credit.
  "core/sqlReadCredits.js": ["da1b0e0a", "97802be3", "bff3bfa9", "dc609a18", "d4aa1e57", "0546a73a", "55f97466", "40c63e01"],
  // #997 syncDiagnostics.js:14: the device label extends diagnostics only; RPC verb inventory is unchanged.
  "core/syncDiagnostics.js": ["e584a4dd", "07479040", "d22c553a", "8f223b00", "e7661c3b", "13ab4bd8", "954b7da2", "29fd6e81"],
  "core/syncLists.js": ["3ec5f6bd", "8a60e37e", "19067862", "25306c63", "c4dbbc54", "c219e6a7", "2348f7b5", "faab500b"],
  "core/syncSuccessors.js": ["8f215712", "252114ce", "b5f282bf", "3b818ded", "2bfe5a52", "60ced14f", "965e228e", "9af31a83"],
  // #997 syncTaskPhases.js:25: task pages keep existing reads while session publication yields to the device owner.
  // #2040: readWholeTaskList reads every page for someone waiting; still only tasks.columns and tasks.list.
  "core/syncTaskPhases.js": ["168fd5b7", "82e2a2f4", "95d469d1", "739771c9", "e9658fed", "cb54fd37", "da87794f", "53efc3bd"],
  // #1694: the conversation host uses the selected device and keeps cache ownership.
  // Inbox marking uses existing thread seen and tasks.read_through operations.
  // Task chat shares its page's read cursors, ask, comment, body and attachment routes.
  // #236: COVER_FOCUS picks focusList or focusDetail by panel face; it moves focus only, with no RPC or method producer.
  // #303: the unread Back badge follows a local count; no RPC or method producer.
  // #367: passes the archive lock's readOnly to the task chat; context.rpc is still its only caller.
  // #405: openConversationPage passes the app's navigate a beforeCommit that arms showChatWhenStood. Its callback restores the
  // list return, syncs the host and moves focus; context.rpc still reaches only the task chat, and the ask sites are focus retries.
  // #425: focus skips an alert's answer field; no RPC edge changed.
  // #467: passes the task chat navigate and the device's model catalog reads, as workspaceTasksTab.js does; context.rpc still reaches only the task chat.
  // #448: only the way in from the agents overview is gone; no RPC, alias or producer edge changes.
  // #1994: a file preview closes when another chat opens; no RPC, alias or producer edge changes.
  // #2023: says which device, task or agent the open chat is, from what it already holds; no RPC, alias or producer edge changes.
  // #790: reveal an open task or follow the alert link through existing navigation. No RPC or producer changes.
  // #829 opens a sub-task alert in the existing task chat. No RPC, alias or producer changes.
  "core/conversationHost.js": ["cf408e3b", "9b5a1d96", "a78d0ef4", "73c489b7", "6d1fd8bc", "cf641c37", "557f2b64", "e08d1be9"],
  "core/inboxMarkAllRead.js": ["fe3254e2", "56b1f288", "7c76d810", "8a0f691c", "6e0993e8", "95fa64fe", "eaa6ae38", "9948ee57"],
  "core/inboxReadBounds.js": ["7b923198", "f362236d", "10b0a5cc", "980fc7ca", "1c53047f", "9348067a", "a01dfe0d", "d8758ae4"],
  // #683: ordinary comments can bind their first session. The captured callRpc, methods and parameters are unchanged.
  "core/taskActionDispatch.js": ["eb30c0ef", "04f0c1e8", "287d55bb", "8a9daba1", "ee21a785", "5751b2cd", "60c85810", "7c20c33e"],
  // #261: a recording is sent through the same attach and comment calls; methods and params are unchanged.
  // #367: a reply with secrets goes through taskCommentSecrets.js; the attach and comment calls here are unchanged.
  // #369: the Send mousedown guard moved to composer.js keepFieldFocusOnSend; RPC call sites and params are unchanged.
  // #417: words are sent through taskCommentSend.js, which calls the same post; RPC call sites and params are unchanged.
  // #701: Chat shares the status notice. Attach and comment calls are unchanged.
  "core/taskChatComposer.js": ["aa6673ff", "9a845e54", "eadaa390", "74bda361", "0a13470f", "14beeb59", "1b0998c1", "6eb07dbd"],
  // #467: the task's own message in its chat. Its editor and checklist save through taskBodyWrites.js, which calls only tasks.update.
  "core/taskChatMessage.js": ["3de1afb0", "0620b434", "b9460ee1", "8af09de9", "e502d242", "1f07eb74", "7a51618d", "3c80c948"],
  "core/taskChatReadMarks.js": ["12e6e5c6", "8c55aa9a", "70fc8ad5", "30d4a16e", "c64f9602", "b5021c54", "430bbd5d", "1c0311ea"],
  // #538: a press that shares a quiet older read is told if it fails; the call is unchanged.
  "core/taskChatReads.js": ["be3a8cd6", "11e86bee", "e0e41ae9", "3aacf249", "3dd20113", "7febc820", "db7c23f3", "29bc004b"],
  // #367: draws the reply on its way from pendingRows; the forwarded read is unchanged.
  // #417: also draws the outbox rows for comments on their way; the forwarded read is unchanged.
  // #461: the attachment wiring moved to taskAttachmentTiles.js, which gets the same forwarded callRpc for the same tasks.attachment read.
  // #467: wires the files of the task's own message as well as its comments'; the forwarded read is still only tasks.attachment.
  // #568: compares the project's badge before repainting; RPC calls are unchanged.
  // #692: interleave cached answers for display. The only forwarded call is still tasks.attachment.
  "core/taskChatTranscript.js": ["704d0062", "a8f84efd", "eae96460", "1dfad90a", "1b0d4f96", "81fddbe2", "ed84f2f8", "8a75a22c"],
  // #701: Reopen uses the existing versioned review repository. Status opens Task info.
  "core/taskCommentStatus.js": ["b1333806", "dcadba97", "97cdfaf3", "ebc6d9b5", "a2ac287c", "12e7e05b", "a23efb2e", "899dcca4"],
  // #345: checks the optional snoozed_unread counts in the reply; RPC methods and params are unchanged.
  "core/taskAggregateReads.js": ["18140385", "4b9fb7c0", "caf0d8fc", "6d8751f1", "cd610d19", "de1a848a", "98471fdd", "74668b76"],
  // #461: a failed card's Retry reads tasks.attachment again past the cached copy, with the same method and arguments.
  // #2172: a whole preview comes over one asset GET where the session has it; tasks.attachment pages are unchanged.
  "core/taskAttachmentBodies.js": ["b6988573", "68fde4c4", "80de8f39", "142fb640", "bb7edb14", "630ddfb3", "2d5b866e", "3b243111"],
  "core/taskBodyWrites.js": ["f957ea76", "1eec90f4", "f6421f21", "60f199a7", "3041eeb8", "6a2061bd", "c4ece2a8", "c5885a52"],
  // #261: the preview strip markup is shared; RPC call sites and params are unchanged.
  // #410: a form can open on given words with a draft of its own; tasks.create and tasks.attach are unchanged.
  // #425: adds level to the filing parameters; dispatch is unchanged.
  // #638: the description can be dictated through core/voiceMessage.js; tasks.create and tasks.attach are unchanged.
  "core/taskComposer.js": ["19728fdf", "c7cccc37", "7cdd0cf9", "51a21e37", "d9ddf033", "a8b605e6", "3e11344b", "05031a74"],
  "core/taskCountReaderRuntime.js": ["dc823412", "765c408d", "09a4bd9d", "959b3450", "116e39aa", "fb67622c", "6afd9df6", "ce9e3eff"],
  "core/taskFilterChoices.js": ["6e7fca24", "b96c853f", "5baa71d1", "9e8c17fc", "9a8ad6ff", "14e53667", "9d583cd0", "032ce3ee"],
  "core/taskApprovalWaits.js": ["8dbf9385", "7840a10e", "9c3fde4e", "eafa936e", "c1e9ac4b", "cf2228e4", "8882e539", "19d388bd"],
  // #344: tasks.snooze and tasks.unsnooze join the fenced writes; no dispatch changed.
  // #1892: Fence the optional task filing mutation with the existing task writes.
  // #425: tasks.set_level, alerts.answer and alerts.clear join the fenced writes; no dispatch changed.
  "core/taskMutationFence.js": ["faea7d32", "b6f378f2", "bb0e43f8", "f989e3b4", "ea982567", "1c88ad7b", "37bb7940", "23c1cc46"],
  "core/taskPaneSummaryReads.js": ["8aa98b84", "c148e585", "dda27dad", "326e2d74", "3f1b881a", "79e8ea96", "e3fd396d", "7a123af7"],
  "core/taskReferenceLookups.js": ["d96512cb", "87a770a1", "4a0ecbe7", "c26db1f1", "e7ad9481", "284534db", "db18cad9", "3cc292af"],
  // #1949: Reviews go out as tasks.comment after a tasks.get read, or through the outbox; both are mapped.
  // #705: The voice preview shares the verdict formatter. The tasks.comment batch is unchanged.
  "core/taskReviewBatch.js": ["6c4ed11b", "1941c64f", "6cd8c0d7", "82dec2a0", "6a327f29", "6b3823b7", "bf96a3c0", "d8a406c0"],
  "core/taskReviewCache.js": ["a8dd24bb", "d7fd739e", "5a3d7934", "1adb99bb", "daaeffe6", "58cdc0aa", "ddf24d77", "12edcaef"],
  "core/taskReviewChanges.js": ["d4d4418c", "52cea778", "bde6bb8f", "da351a1c", "17d32b6c", "0e464521", "ca527b34", "000bd0cc"],
  "core/taskReviewControls.js": ["c9609d6d", "752a0a47", "62b312b1", "7e5094a2", "ef4d139b", "026648d4", "bd80c2ea", "e40e267b"],
  "core/taskReviewDelivery.js": ["09ee9aff", "b389e1c5", "78bc1b0b", "44cda5ed", "e7157cc0", "1a76d810", "7213dbc7", "6cff05b2"],
  // #461: a picture's card repeats the existing file read on Retry, or once the computer is back; methods and params are unchanged.
  "core/taskReviewFiles.js": ["bb920dcb", "9cd5d301", "d154e438", "f422f472", "a4ab4eba", "287f5863", "d2663805", "e6fe5971"],
  "core/taskReviewLifecycle.js": ["c6700d0a", "6a0a62da", "04aa407c", "f3beac3d", "4720befc", "acef80c2", "97a8662c", "4f1fa33a"],
  "core/taskReviewMerge.js": ["3f945ae3", "9fc65fae", "c32e2d92", "dbfd041d", "e5824be6", "f4f4f84c", "cb641669", "432efdb6"],
  "core/taskReviewPage.js": ["63276a55", "a57d155f", "9c0fce9d", "efe1ee25", "3066ae71", "16266fac", "1558a42b", "46022b6b"],
  // #1978: refusedByBridge moved to bridgeApi; RPC call sites are unchanged.
  "core/taskReviewSend.js": ["9258d021", "a893ef6c", "2f7ac287", "2126d81b", "cd53f31e", "50ab70e9", "d3551301", "52fa6b81"],
  "core/taskReviewReads.js": ["b8f024e8", "a779eb28", "3bb33ef2", "18fae770", "3dbbca9b", "151b90f9", "77b248ef", "05d307c0"],
  "core/taskReviewReclaim.js": ["39f9773b", "9fb74944", "f19e9d44", "8698c30d", "cbd907a0", "bde50825", "b8601ff9", "a2100184"],
  "core/taskReviewSupport.js": ["8968d2f2", "c20d3ac2", "4eb69641", "e0107a82", "fe97ff05", "1945fdb0", "64037f29", "152be96c"],
  // #1228: Mark later / Promote / Detach (tasks.update) and Add sub-task (tasks.create); a refusal re-reads the cached lists and summary (no RPC).
  "core/taskSubtaskActions.js": ["9641ccf3", "f14e04d5", "761f38dc", "cbe7912b", "6e3ba3e1", "6c0f0a1c", "f21a404d", "5e09c264"],
  "core/taskSummaryReader.js": ["a9ed4098", "48ff6f48", "9c6a8e42", "a99e8210", "e43a6187", "b3795253", "25a4a110", "65591e0c"],
  "core/taskView.js": ["4fd3e244", "f2bfcaab", "db8f8451", "c5e0abdb", "ffb514fe", "7fb09d91", "21aa6d62", "f3ac87da"],
  "core/taskWaitingOnActions.js": ["576156a7", "454cbd39", "333d8645", "9f62ff9e", "00e96c90", "55eb5f60", "441927a5", "f6cf4597"],
  "core/terminalWebSocket.js": ["75c754f5", "89a8eb9c", "d41c868b", "b017fe76", "b9264d8c", "f5224faa", "dca40045", "e7bcb53a"],
  "core/theme.js": ["80127f00", "fc794125", "3eb842a6", "325fc13e", "32dd0931", "cbe6e926", "f2508033", "267e34ff"],
  // #2172: a whole preview comes over one asset GET where the session has it; thread.attachment pages are unchanged.
  "core/threadAttachmentPages.js": ["4dd513b4", "4f9f2d2d", "e3b0a486", "1316f6b8", "eb8f1a23", "445f6ca2", "02397fab", "aa6edcd3"],
  // #462: generation helpers moved to threadGeneration.js and the marker list carried; its reads are unchanged.
  // #1024 uses thread.page with after_sequence for each forward page. The method and capability checks stay the same.
  "core/threadSync.js": ["44bc8132", "b47aba8a", "ed000670", "6adbe778", "487bf36c", "2e9878c3", "c36991d0", "73f997c7"],
  "core/trackerPages.js": ["5edbf385", "c334b6f7", "c8c84117", "8b6469f1", "6a907f46", "03d2e02b", "a60b26f3", "82d69a0c"],
  // #1228: the Sub-tasks section's placements and Add go through core/taskSubtaskActions.js (tasks.update, tasks.create).
  // #1432: Ordered metadata edits use tasks.update, tasks.close and tasks.reopen.
  "core/taskHistoryV2.js": ["796edf3c", "c0f93a3f", "c7d98e1f", "c1b7b428", "fd59de9e", "c76c680a", "17b8e64f", "47745826"],
  "core/taskListV2.js": ["085edbd5", "79577f79", "5354c001", "d22633e4", "7339b4c4", "e957f0ea", "5833ba68", "6fbd9e6e"],
  "core/taskMetadataEdits.js": ["5bc27b4d", "798754ad", "b208e678", "f87beb34", "da773e36", "47f2b0d3", "0ca44ca6", "503a4a0a"],
  // #254: the watch reply check moved to taskWatchAuthority.js; RPC call sites and params are unchanged.
  // #261: a recording is sent through the same attach and comment calls; methods and params are unchanged.
  // #367: comment secret controls moved to taskCommentSecrets.js, which gets the same archive-fenced callRpc.
  // #369: the Send mousedown guard moved to composer.js keepFieldFocusOnSend; RPC call sites and params are unchanged.
  // #417: words are sent through taskCommentSend.js, which calls the same post; RPC call sites and params are unchanged.
  // #461: the attachment wiring moved to taskAttachmentTiles.js, which gets the same callRpc; methods and params are unchanged.
  // #425: mounts the alert panel; level picks go through levelChanges.js.
  // #467: status, priority and label writes moved to taskMetadataActions.js, shared with the task chat. They still go through dispatchMetadata
  // and taskActionDispatch.js as tasks.update, tasks.close or tasks.reopen.
  // #506: the level menu wiring moved to taskLevelControl.js, shared with the task chat. Picks still go through levelChanges.js.
  // #538: the alert's button uses the comment seek; its answer says when a failure was told. No RPC change.
  // #568: reads the project's badge from the cached feed to draw it; RPC calls are unchanged.
  // #701: The shared notice takes over the comment box. Existing task calls are unchanged.
  // #906 refreshes cached secret times on the page clock. RPC calls are unchanged.
  "core/trackerTaskPage.js": ["39a03117", "d3877c78", "dd48d651", "72be80ee", "e43005d7", "49cbe651", "bbe1ebbd", "0604ff0d"],
  // #1689 sends canonical status via tasks.update and uses legacy close/reopen with older columns.
  // #2040: a reopening also hands over the task it answered with; tasks.update, close and reopen are unchanged.
  // #739: shared status writes moved out of the board. The same three methods remain.
  "core/trackerStatusWrite.js": ["e9df40bb", "be5cdc02", "05e56244", "358c98c5", "8fb67fb7", "1750f6d7", "229c82ee", "44a4955f"],
  // #345: a timer repaints when a snooze ends; RPC call sites are unchanged.
  // #425: places tasks and Needs you rows from the alert cache; no RPC edge changed.
  // #568: reads the project's badge from the cached feed to draw it; RPC calls are unchanged.
  // #577: keeps the progress dashes pulsing in step; RPC calls are unchanged.
  // #739: result text and Later are local. No board move calls. Queue uses the existing placement action.
  "core/trackerTasksPane.js": ["a4bfe08a", "d3c0ae39", "de702855", "9ff09397", "219b2a20", "05da043c", "26bc6990", "a3daf91c"],
  // #673: literal transcription.settings, and transcription.configure with a mode when the
  // chosen device is off and the page has said so; otherwise hands that one device's caller to the job and the panel.
  // #689: watches the chosen transcriber's settings and supplies its caller for live audio.
  "core/chosenTranscription.js": ["9400a466", "ecee1acb", "b6b0308e", "d6060caa", "657f496a", "ebaff4a5", "83243c97", "f057e736"],
  // #689: literal live_start, live_append, live_status and live_cancel, all on the initial caller.
  "core/liveTranscription.js": ["be583bd0", "c77d34a1", "e28183f5", "2de01737", "e27b845e", "e40baec5", "0fb3e0fe", "c6bf4e27"],
  // #557: literal transcription.engine_status, install, cancel and remove for the mounted device.
  "core/transcriptionEngine.js": ["6722b86c", "9aae5702", "0eecc261", "8f1295f7", "904552e8", "ffd1e824", "6b6fa1e2", "4f44668d"],
  // #556: literal transcription.start, status and cancel on the caller it is given.
  "core/transcriptionJob.js": ["72b43e1a", "9a7248d4", "7aabfe9a", "144ff87b", "71d16fc9", "680cf6f5", "9de93396", "168d071a"],
  // #556: literal transcription.configure for the mounted device; its Test goes through transcriptionJob.js.
  // #557: hands that caller to transcriptionEngine.js.
  // #673: sets up the device chosen in App settings and never sends its mode.
  "core/transcriptionPanel.js": ["b62b0a46", "8a6458d3", "d63cbfae", "f71a4816", "defbcbee", "bf73d230", "c6e6cec8", "f83299b5"],
  // #556: literal transcription.settings, and one device-bound caller.
  // #557: the watcher is shared; transcriptionEngine.js gives it its own literal read.
  // #689: The cached capability check names all four live transcription methods.
  "core/transcriptionSettings.js": ["4d9f118f", "eed3f733", "85585957", "1fff09a2", "f0b2adba", "b5fc44f1", "f256423c", "b77a4d76"],
  "core/turnReminder.js": ["5b0df497", "225a4890", "49ee07c3", "655a3555", "aab045b9", "3d520d33", "79363367", "e22abb82"],
  // #462: reads thread.user_messages, one conversation at a time.
  "core/userMessageMarks.js": ["6998594c", "5e626184", "04722586", "c0b5af7f", "2d9adce9", "25906147", "7f671aa9", "8965ac00"],
  // #1228: the Later tab promotes through core/taskSubtaskActions.js (tasks.update); its scope is a tasks.list query.
  "core/userPresence.js": ["b4a43148", "8352b41e", "f38b7e72", "b03317b3", "ca411d39", "6e7fb659", "b308effa", "511a43aa"],
  // #846 uses a local preference and plays the preview's existing source.
  // #855 updates controls from the media clock and DOM events. No RPC or new storage.
  "core/videoPlayer.js": ["c9f2cf9f", "444a89a9", "9f218521", "d134b692", "ef06d44f", "7c9134eb", "c17933d2", "b361ba4e"],
  // #1941: a renewal that changes whether voice takes a starting map ends voice; the ticket resource is unchanged.
  "core/voiceAgent/browserAccess.js": ["7488e716", "15541d3a", "a354ecfa", "8d32882d", "f60ddcb5", "d712d100", "a70919a7", "13132ec7"],
  // #1909: reads the WebRTC greeting's voice marker; no method.
  // #1941: reads whether the bridge takes a starting map; no method.
  // #2002: reads whether it takes the page's time; no method.
  // #2129: reads whether the bridge takes which calls wait for the user; no method.
  "core/voiceAgent/descriptor.js": ["c8e00f60", "e647fb68", "77f2835d", "144a736e", "880022af", "8b08118d", "7a8f91f3", "65d53230"],
  // #2038: Always sends one exact-snapshot opinion through the existing tasks.comment resource.
  "core/voiceAgent/directVerdict.js": ["5a96aa98", "f18e5d83", "d640f5e1", "12bdad18", "4a738afc", "62160af6", "33713656", "5d8112e0"],
  // #1920: actionTools (its RPC site is in requestAnswers since #1978) and readTools take a spoken name for their target; RPC call sites are unchanged.
  // #1941: actionTools, dataReads, filing and readTools act on session IDs and place each row; RPC call sites are unchanged.
  // #1945, #1949: sends the way typed chat does and reports a refused message; RPC call sites are unchanged.
  // #1950: a failed request or review read gets its own reason, never "changed"; RPC call sites are unchanged.
  // #1950: answers only a request voice has been given; RPC call sites are unchanged.
  // #1968: says what makes two changes the same, so a request makes each once; RPC call sites are unchanged.
  // #1978: answering moved here from actionTools. alerts.answer goes through core/alertActions.js; tasks.comment serves older bridges.
  // #2000: a comment's reply is still read once its call has ended; RPC call sites are unchanged.
  // #705: Show the full option instructions. The alerts.answer and tasks.comment calls are unchanged.
  "core/voiceAgent/requestAnswers.js": ["8afe5772", "4ca6d9a6", "acfd345a", "55b52de9", "8c477e3e", "bbf644df", "a245efc7", "2f6f38b4"],
  // #1950: failed task and review reads are told apart from missing ones; RPC call sites are unchanged.
  // #1950: reading a task also returns the requests it showed; RPC call sites are unchanged.
  // #1950: reading a task moved to taskReading.js; RPC call sites are unchanged.
  // #1976: fits recent messages to the room there is; RPC call sites are unchanged.
  // #1978: a request in an agent's chat is read with the thread window it already had; no new method.
  // #2040: adds a time limit for a read; RPC call sites are unchanged.
  "core/voiceAgent/dataReads.js": ["154422cf", "c807dd56", "73e452fd", "cdd6e06a", "9df3b10b", "25b87975", "6a522c82", "a25b6e5f"],
  // #1968: files a task once per request and says when it has no description; RPC call sites are unchanged.
  // #705: Preview uses the task composer fields. Filing still uses tasks.file.
  "core/voiceAgent/filing.js": ["f85a702f", "a33c1cef", "40936794", "3e4a8b0c", "1516c142", "0962377d", "cea0e339", "32352798"],
  // #1950: lists waiting tasks whose request could not be read; RPC call sites are unchanged.
  // #1950: request pages come from one held list; RPC call sites are unchanged.
  // #1950: gives a request whole when it is read; RPC call sites are unchanged.
  // #1970: a search that finds nothing gives the closest names; RPC call sites are unchanged.
  // #1968: an empty list says what was searched; RPC call sites are unchanged.
  // #1976: fits each lookup to the room there is; RPC call sites are unchanged.
  // #1978: requests come from the alert cache where a device keeps one; RPC call sites are unchanged.
  // #2023: a lookup names the exact thing it is about, and its answer is made anew when given; RPC call sites are unchanged.
  // #2040: finds tasks by agent from the whole list that wholeTaskList.js reads; its own RPC call sites are unchanged.
  // #2118: get_context looks at the screen again when the page changed under it; RPC call sites are unchanged.
  "core/voiceAgent/readTools.js": ["1ac7f307", "650b0457", "7cbca2a4", "a7b342d3", "a593949f", "960bc148", "9e507a2e", "4007315b"],
  // #1934: names a call the bridge cancelled because the user spoke; no method.
  // #1968: says which turn a call belongs to; no method.
  // #1976: hears that the results of a reply were too long; no method.
  // #2020: a withdrawn call still sends its one answer; no RPC method or producer.
  // #2043 reads the bound service registry on the current greeted session.
  "core/voiceAgent/serviceList.js": ["db0aa749", "1bbca325", "ca9316b4", "e76bdf50", "7620d482", "eddf0c66", "a6164129", "cf15917c"],
  // #2129: says which calls wait for the user on the screen; no RPC method.
  "core/voiceAgent/toolFrames.js": ["9367a087", "8eee966a", "8f39dbaa", "7cc74ba8", "f586ec57", "7cefc26c", "7f4ade88", "f5914101"],
  // #2040: reads one task again with literal tasks.lookup, or tasks.get on an older bridge, then moves it
  // through taskStatusMove.js: tasks.update, and tasks.close or tasks.reopen with older columns.
  "core/voiceAgent/taskMoves.js": ["185465fa", "09f77ff0", "dd257f39", "11300b64", "48f695dd", "4084081d", "6bd7c580", "f2fb8783"],
  // #2127: assigning one task. Its one call is tasks.assign, on the device that has the task, after taskMoves.js reads the task there again.
  "core/voiceAgent/taskAssign.js": ["d9b1d942", "3323d104", "bbb48a91", "0369f152", "3a22afd2", "4a3fb2fe", "6a541db9", "440fe81e"],
  // #2040: reads a project's whole list through readWholeTaskList: tasks.columns and tasks.list only.
  "core/voiceAgent/wholeTaskList.js": ["a811d838", "bfa0ae02", "373c9b32", "77294b0b", "b01db480", "f0555522", "19113d45", "e23bf317"],
  // #1909: the voice protocol also runs over a peer channel; the ticket resource is unchanged.
  // #1895: a takeover close code gets its own reason; the ticket resource is unchanged.
  // #1941: sends the starting map before the first audio; the ticket resource is unchanged.
  // #1969: reports ignored speech and asks for its answer; the ticket resource is unchanged.
  // #1968: ends a turn that reached a request limit; the ticket resource is unchanged.
  // #1976: passes that on; the ticket resource is unchanged.
  // #2002: says when sound was recorded; the ticket resource is unchanged.
  // #2027: carries on after the page was busy; the frames and the ticket resource are unchanged.
  // #1939: accounts for the microphone opening wait before reporting lost samples.
  // #2092: waits through a stall before ending voice; the frames and the ticket resource are unchanged.
  // #2129: passes that on; the ticket resource is unchanged.
  "core/voiceAgent/wss.js": ["fdab1c00", "d1434a60", "f356c447", "04f40a90", "54b1ce2c", "42d81d6a", "29362625", "93bf0cc4"],
  // #2033: a new session's follower answers with what the old one last showed; its call wrapper and readers are unchanged.
  // #2033: publishes only what differs from its last publication; its call wrapper and readers are unchanged.
  "core/watchedTaskFollower.js": ["15e73cbf", "8cd9ca4b", "9eb92e94", "5ccfb29e", "4611ed56", "0b6bb1a7", "2d95a9e4", "83df7607"],
  // #425: a device that keeps levels shows a note instead of the switch; the existing calls are unchanged.
  // #575: the note names the bell instead of the menu; the calls are unchanged.
  // #647 watchSetting.js: the levels note uses the shared level names; no RPC or mutation dispatch.
  "core/watchSetting.js": ["1d2853b1", "65b7b7b6", "2e3afc4a", "7021c219", "6197a9b3", "781a7b5d", "3ee88beb", "c4718142"],
  "core/watchToggle.js": ["0c994a20", "9e96598d", "45a92ac1", "3e8a83f5", "95ceaa15", "a98a3720", "f3cad429", "79b9fc50"],
  "core/webhookPanel.js": ["f385188e", "b87a1135", "d0cad001", "9aa3a6ae", "38a03f47", "e100d57f", "f4ef19e8", "af192b1c"],
  "core/webhookRotateDialog.js": ["230faf4f", "06037327", "033c01ba", "44d410b7", "3d244b50", "98c6ed36", "1dbc74bd", "2d8da8d1"],
  "core/workspaceDefaults.js": ["7be9f0b8", "a7575aa4", "d7e91b35", "7fd62fde", "73a8c9a9", "2eb68f0f", "84e97df3", "64b3da0c"],
  "core/workspaceGitInitialization.js": ["2b018fe5", "248c6586", "27051b5b", "6a7f6f9e", "daebd529", "68ef1bc8", "af4ea4be", "ae2c1581"],
  // #982: the daily check time opts out of autocomplete and autocapitalization. The settings calls are unchanged.
  "core/workspaceLifecycleSetting.js": ["afd7e85c", "d84fb456", "35399fdf", "a280c8c0", "d982e12c", "5c42ae90", "929c660f", "9926896a"],
  // #345: the lock toggle is exported for the Inbox menu; its call and pending check are unchanged.
  "core/workspaceLock.js": ["c3a8eed8", "7f57c080", "a1e76a48", "385d6c19", "1677f774", "2097d15d", "9ed187fa", "0883b5c7"],
  "core/workspaceRefPicker.js": ["8e52ee89", "75a29f02", "4ede31a8", "68cbfb6d", "dbc1c227", "0642e2a9", "a7dd1729", "4503b2bc"],
  "core/workspaceReviewEntry.js": ["8e00749f", "50a69c93", "0220dbd5", "6bb14f0c", "865cb452", "51185ce8", "ad9f0c69", "cba9c7fd"],
  "core/workspaceReviewForm.js": ["fb9ce6ab", "2ce7d12e", "67a419c2", "17482932", "41a0039b", "413b26f3", "b5450d4a", "7e00b59e"],
  "core/workspaceReviewTasks.js": ["9e32bb91", "f2cd9310", "7bd537e9", "edfb1160", "3c2f6782", "ce3c9d11", "fbafd4a0", "fa948f86"],
  // #403: only the header comment changed (Workspaces settings instead of the Workspaces tab); the workspace.measure_sizes ask is unchanged.
  "core/workspaceSizes.js": ["f51f6966", "86bd6792", "e3ebc25c", "adec2802", "6ff8f993", "ea1252ea", "1a10fb2f", "f86e2d0b"],
  "core/workspaceSuspension.js": ["771fec4f", "d4dc4554", "b40ef642", "87773024", "fd74bdf7", "e4a2cdd3", "6426d5c3", "f12ecc75"],
  "core/writeOperationCache.js": ["69aff39c", "9652c392", "a5220ffa", "cac0d5ce", "e0f10d2a", "6783d214", "8be8336e", "9f996bdb"],
  // #1471: Thread delivery labels are local projections of intent and acknowledgment.
  "core/writeOperationEffects.js": ["8a9e1627", "7b10d228", "4999c136", "5f9b4a06", "01146cf1", "36c46357", "d8b559a5", "73fee020"],
  "core/writeOperationIntent.js": ["f91893fa", "a8a72805", "d4edc518", "cf01ddd6", "d1b2fb80", "2db8d877", "af171ff4", "cd082a67"],
  "core/writeOperationRefresh.js": ["f02abc01", "147cae14", "90072895", "fedabc7c", "89ad4001", "afe5859c", "7dfbb4bf", "351ce24f"],
  // #1201 exposes the existing initialization promise to cache boot.
  "core/writeOperations.js": ["6297a8a9", "43309bb5", "6e8d3fde", "cb344d78", "75c929d9", "a6f62a14", "ebf4000b", "2a7a543b"],
  "push.js": ["db12600b", "f62bc315", "b24af0c7", "8d28b42d", "e7624b01", "0ac3ec3a", "d5efdc06", "9818f06a"],
  // #1065: browser teardown follows its containing overlay or page host; filesystem RPC edges are unchanged.
  // #1488: Opt-in Cancel markup for the wizard leaves filesystem methods and arguments unchanged.
  "sheets/browser.js": ["748672e6", "3eb0e86d", "3fbc7a3f", "faa3bf03", "92eebfd7", "ff605d66", "60f58f3c", "3cc29cb9"],
  "sheets/newRepo.js": ["ace50377", "2d7dbcbf", "22b6a91e", "85826e91", "efd20a3e", "98610887", "0e2bac49", "f8991159"],
  // #997 projectSettings.js:232: the existing project.list loader delegates to owned device recovery.
  // #1065: positive ownership evidence gates both card rendering and editing.save.
  // Source replies use the shared identity-preserving writer; project-scoped methods/selectors and project.list refresh are unchanged.
  // Opening teardown and atomic Sync adoption retain current project metadata; no RPC edge changes.
  // Source refusal notices survive cache repaints; existing RPC verbs and parameter producers are unchanged.
  // Retired-frame picker cleanup and committed navigation release only the project settings opening.
  // #1100 review: confirmation follows the saved delete mode and offers only available archive guidance.
  // #1100 gate follow-up: retain Danger zone for archive-only devices while keeping delete hidden.
  "sheets/projectSettings.js": ["86760ce5", "d301f717", "9e659e40", "e288a714", "8c90f2bc", "c65f018e", "5348f7e8", "4cfdb217"],
  // #1316 moves the existing project.add_source and settings.get calls into shared source controls.
  "sheets/projectSourceControls.js": ["20a027e0", "d98f37f4", "047941d3", "e9c30e4c", "9f4f2396", "efa38ca1", "1536fd3d", "fd0c5a23"],
  "sheets/projectSources.js": ["0b7c09ab", "24c22c9c", "65575e97", "3160e9dd", "51cf8d97", "40da021e", "f840b5a1", "495b5437"],
  // #1065: sheet-owned in-flight state blocks duplicate Sync requests; the accepted callback, RPC method and selectors are unchanged.
  "sheets/sourceSyncControls.js": ["8f215033", "417602bf", "3912d17f", "203c35ff", "25b65bcb", "29ee8bd5", "fbb9c91d", "6b1c51fe"],
  // #997 workspaceSettings.js:292: the existing project.list catalog loader delegates to owned device recovery.
  "sheets/workspaceSettings.js": ["65b0d6c1", "6a9af2b1", "a049dcaf", "cf3e330b", "75dcafb0", "17fc49a8", "02fbc991", "0c981150"],
  "terminal/manager.js": ["7a1131c9", "bcdc852d", "85b2e194", "bfafdea3", "f7860398", "5791771b", "7cd93d1f", "75544a65"],
  "terminal/paneSession.js": ["a94889d2", "8b930957", "1441340d", "a24769b2", "36bb050f", "cbfb2350", "76340436", "76442c39"],
  "terminal/session.js": ["9243910d", "807bb2d7", "f42ae6b3", "8d16a483", "056ccbea", "7717cf1b", "1211a1f7", "2a85b224"],
  "terminal/webSocketBinding.js": ["9ea70ee5", "2a1734a9", "204d8419", "652c5d0b", "65e14904", "efd0c921", "81227336", "41f6f0c8"],
  "terminal/webSocketSession.js": ["2bb220c6", "ced6a010", "128fd83b", "98f9a6a4", "5aeb7a00", "454c5fdb", "33f217a0", "02068d44"],
  "views/archive.js": ["f9ecc75b", "34a1dbe8", "f36c7036", "c028dd00", "93f1e7c1", "9b6a10ae", "33fb3389", "981e1df7"],
  // #402: leaving hands the navigation back through releaseDirectoryRail. RPC call sites and params are unchanged.
  "views/branchView.js": ["73e47f00", "a2738d06", "bba40e1b", "bb49714c", "e25b8037", "c4c13f37", "a222d8d0", "749697f2"],
  // #277: names project.activity only to look up support; reads go through core/projectDetails/records.js.
  "views/deviceDashboard/activityCalendar.js": ["de414d16", "e7ba9074", "be2167bc", "d5c0c56b", "d3e2c43c", "504ebb89", "01a09024", "64d2bee7"],
  // #275: Mounts the shared project list with the device's existing RPC; it starts no method of its own but device.metrics through its refresher.
  // #324: drawn in the dialog's own host; no RPC edge changed.
  // #672: the project list, and its forwarding, moved to views/deviceSettings/projects.js.
  // #958: Display the connection hostname on the label. No change to device.metrics or RPC dispatch.
  "views/deviceDashboard/page.js": ["b8043d5f", "70ca9a3b", "e7da5de0", "2cff67e8", "69e9dcfb", "61dae176", "23a9894a", "bcaecbff"],
  // #277: names project.measure_disk only to look up support; the walk starts from the reader's press, through core/projectDetails/records.js.
  "views/deviceDashboard/projectDisk.js": ["cdfd1004", "2329b604", "d651cbe7", "629503c7", "166c0134", "4a7c4303", "a7d86acb", "3963e133"],
  // #997 deviceProjects.js:82: the existing project.list loader delegates to owned device recovery.
  // #275: Rows may carry cached work, and a failed read is asked again once the device is back; methods are unchanged.
  // #672: rows are links and an unread list says so; project.list and the create paths are unchanged.
  "views/deviceProjects.js": ["c6e31b18", "c3868f36", "c5083524", "a84f6194", "b36f7e7b", "7af8197f", "1427982f", "da0a1cf0"],
  // #179: passes the device's name for the install confirmation; calls are unchanged.
  // #275: The settings.get read is unchanged; the connection and the projects folder moved to their own modules.
  // #1960: Says it is connecting while the page waits for its machine; methods are unchanged.
  // #672: stands the Projects category; its own calls are unchanged.
  // #879: Only the notice visibility changes. Settings and webhook calls still use the device context.
  "views/deviceSettings.js": ["ee4d4c74", "ef85838c", "bdde4ae1", "26c001f4", "274f2490", "c03119ab", "bf6c1405", "abb08532"],
  // #672: forwards the shared project list's existing project.list and project.create to the device's own context, as the overview did.
  "views/deviceSettings/projects.js": ["41847da0", "a7b521bb", "0ae5caa3", "4f8e18d5", "52384030", "d0e3fe49", "04ef5a49", "131d1a15"],
  // #275: The existing settings.set projects_dir write, moved from views/deviceSettings.js.
  // #672: the overview link is gone; settings.set is unchanged.
  "views/deviceSettings/projectsFolder.js": ["00d621bf", "9ff94981", "9f0b49b0", "4fc24926", "3e078518", "5b552aee", "bc94ceba", "12d565ed"],
  // #275: Forwards the page's existing calls to its own opening, moved from views/deviceSettings.js.
  // #1960: The opening waits for a machine that cannot answer yet; what is forwarded is unchanged.
  "views/deviceSettings/settingsConnection.js": ["2a8639b1", "9e9d3f43", "c452a8db", "ddaa300a", "636f1f8f", "83b71084", "5932e72e", "9516cf70"],
  // #1052 retry review: settings-owned results alone authorize totals/empty states; pending pulls hide earlier errors. RPC edges stay unchanged.
  "views/environmentsSettings.js": ["19a7f382", "773325b7", "df99498a", "0f50b4cd", "b1a05abc", "7169ebad", "1e35f3c1", "fc6dd4ac"],
  // #461: a picture's card repeats the existing file read on Retry, or once the computer is back; methods and params are unchanged.
  // #2172: a picture, sound or video is read over one asset GET where the session has it; fs.read is unchanged.
  // #2245: the caret is placed in the text as the editor holds it; methods and params are unchanged.
  "views/files.js": ["d67141f1", "3f74ac6d", "4090c2f7", "8feaeb1b", "cc207699", "f90b3b73", "7a87a235", "2f0b60dc"],
  "views/projectChanges.js": ["a026e8d5", "a98c8426", "fcbe395b", "700f1af4", "87ac760b", "0241758c", "11c8e263", "641fb899"],
  // #1316 shares the scoped source dispatch with the routed settings section.
  // #1488: Share the folder dialog shell while keeping the existing scoped source dispatch.
  "views/projectSettingsSources.js": ["a9e7bbe0", "7c1ab165", "42acbd2f", "5ce64367", "622a4eb8", "f590595a", "5ecb8a92", "50dfb891"],
  "views/projectTaskStallSettings.js": ["33e8856f", "e84a6ca5", "76b7290e", "c14a425d", "bca28980", "765a0cf6", "013813e7", "95ce24be"],
  // #324: link reads and writes go through the page's own hash; no RPC edge changed.
  // #403: the workspace list left for views/projectWorkspaces.js with its finish/reclaim dispatch and size asks. The Files and Changes callers are unchanged.
  // #402: only the header comment changed.
  // #410: mounts a project page beside its other faces; it sends nothing itself.
  // #721: the page now receives workspace updates from the feed. RPC calls are unchanged.
  // #951: Removed the Tasks workspace prompt. Files and Changes RPC calls are unchanged.
  "views/projectView.js": ["32124e25", "4d29cebc", "4dd055ae", "12066637", "dcd52d1c", "a706dde2", "3f64bca7", "4d48d84a"],
  // #403: moved from views/projectView.js. The same workspace.finish and workspace.reclaim calls, with workspace_id alone, still go through
  // the mounted archive boundary; size asks still go through core/workspaceSizes.js. No new method or param.
  // #425: rows show alert bubbles from the cache; no RPC edge changed.
  // #672: only the empty text changed.
  // #724: The workspace name line displays the existing cached unread total. No RPC or producer changes.
  "views/projectWorkspaces.js": ["a594e2cc", "2446866c", "1941c783", "2dd5af90", "40b62feb", "1431ae70", "4e4a3289", "1f8187d9"],
  "views/taskReview.js": ["112d1f1f", "7309356c", "fd20c242", "7e09ce78", "1e19776e", "b7934d61", "d516dcb8", "f8d23229"],
  // #324: link reads and writes go through the page's own hash; no RPC edge changed.
  "views/taskView.js": ["31c12780", "bacf4a02", "8adcfc78", "d95007fb", "b48ebede", "f1aa2e86", "746456f5", "7396a06d"],
  // #402: only the header comment changed.
  "views/workspaceView.js": ["1f9336c2", "b8e3257a", "b9b29118", "4132136e", "bb9b3603", "b5d87186", "636ed9e2", "e9b936f8"],
  "views/worktreeReview.js": ["cd63da82", "cf0778d2", "a7815d51", "86bc00f9", "4c20e33d", "69efd1e5", "99a466cf", "78b540b8"],
  "core/directoryPages.js": ["a87298bf", "b36f86bb", "b403663e", "60443133", "f44faa0c", "08785226", "0bf03555", "f97b82e2"],
  "core/directoryWatcher.js": ["a7edf505", "a760868d", "4ed84924", "fd592a3b", "08f1c35c", "12b3c9da", "621ffeb8", "d16a7185"],
  // #1289: secret-capable openings dispatch the existing bounded detail POST.
  // #1950: Voice reads the whole timeline with a plain tasks.get, the only form HTTPS carries; call sites are unchanged.
  "core/taskTimelinePages.js": ["bc44067b", "dde5ffc2", "5babc68f", "40abfbe7", "df9367a6", "3c655294", "dc060620", "5477f1c7"],

  // #1087: progress reads retained landing evidence; no RPC or producer changes.
  "core/createWorkspaceProgress.js": ["d6ca750c", "966772f3", "3fe89904", "c1a2c70d", "0c85f80b", "ddfe75df", "6161caaa", "a717c9e9"],
  // #1087: project and environment discards keep their existing methods/selectors,
  // each using its own creation operation ID retained across Resume and retries.
  // No new method or resource.
  // #1088: project/workspace names are separate and blank workspace names are omitted; RPC methods and target dispatch edges remain unchanged.
  "core/createWorkspaceTargets.js": ["b8ac2447", "5fc3f3b6", "d944398f", "73374fd9", "cb93576e", "766e488f", "92dcf3e8", "73b467f0"],
  "core/writeOperationProgress.js": ["b9b772a7", "5a3414ab", "0d62e1e9", "72ec36ed", "053bbb26", "28063cd4", "1c1e1f88", "b8300944"],
  // #1088: optionalProjectName derives the project label while the workspace draft name stays independent; RPC dispatch is unchanged.
  // #960 orders cached environments by recency for New project. No change to method selection.
  "core/createWorkspaceWizardModel.js": ["34ee83a1", "0406c4b4", "37b56285", "1a005364", "aa15da74", "8b337e2c", "c78aa2d6", "cda24022"],
  // #276: Reads device.metrics_history while the device page is open, one read per device and range at a time.
  "core/deviceMetricHistory.js": ["daca389e", "edc495a2", "1f2eee82", "7862d34f", "114805a1", "dae6631a", "044e275c", "ea39ce1b"],
  // #275: Reads device.metrics while a device menu or overview is open, one read per device at a time.
  "core/deviceMetricsRefresh.js": ["63d8b6c3", "827a4096", "30b77556", "7a0d4ef7", "7b4db094", "5e914a61", "dc4723c1", "e89dfba4"],
  // #1100 review: read the saved mode for confirmation; clear only the completed local attempt after cache publication.
  // #1100 gate follow-up: device caller preflight preserves away refusals on frozen params.
  "core/settingsDeletion.js": ["b9400e09", "f574325a", "1ffed6c6", "b9488f09", "dad4838c", "25f47364", "689fbe71", "c064c7f3"],
  // #179: literal bridge.rift_install_status, bridge.install_rift and settings.get only; the
  // install names the mounted device and the version and action its status answered.
  "core/riftInstall.js": ["54225c4c", "0c032b8b", "4c708f27", "1329ae5a", "a5a50501", "d27d4e80", "1b964678", "0e35cd30"],
  // #1315: the routed view and legacy sheet share the existing fenced project.list pull.
  "core/settingsRecords.js": ["e2c6007d", "763773f1", "3407d7e3", "b2e06cfa", "06a5966a", "7f18bc11", "24c5c219", "c4333033"],
  // #2240 binds negotiated event delivery and catch-up to named v2 resources.
  "core/httpApplicationSocket.js": ["eb7bd6c5", "03dfa579", "7ab7fbd8", "28a03838", "ec9ba0c3", "e81c3fc5", "f7b0bb30", "541fee33"],
  "core/httpDeviceConnection.js": ["d325f7dd", "bf4c8cf0", "bdd04e6e", "b77a2ad7", "70cc8cc4", "c2f8c9f3", "0b88a717", "870a66df"],
  "core/liveProjectedView.js": ["6cb5fbb5", "34d98e5f", "3f583014", "1d3588f8", "0e823074", "bac876df", "8d0243b4", "72a3afff"],
  "core/liveTaskTimeline.js": ["3b806a59", "dc3914cd", "e71bbab1", "09e494e0", "61c5f35c", "87fb83e8", "5d928eb9", "f4394575"],
  "core/liveThreadWatch.js": ["903072c8", "028c9923", "0c82e6cd", "2afb8b29", "50a5ace0", "10056736", "0136b679", "49725a7e"],
  "core/rtcResourceV2.js": ["a203da0f", "46f19716", "51ae854d", "6cc61667", "a035ba30", "68665157", "8e07ea19", "5e72a62f"],
};
const sourceFingerprints = Object.fromEntries(Object.entries(sourceFingerprintParts)
  .map(([file, parts]) => [file, parts.join("")]));

// Pin method-producing expressions and dynamic dispatch arguments separately
// from literal collection. New/changed dynamic sites must be reviewed rather
// than disappearing because their first argument is not a quoted string.
const dynamicSites = {
  // #2240 places the opaque upgrade ticket in the WebSocket handshake.
  "core/httpApplicationSocket.js": ['producer `ticket.${ticket}`'],
  // #2240 reads changed_since and continuations on the watched thread message resource.
  "core/liveThreadWatch.js": ["readPages ( before )", "this . readPages ( before )"],
  // #1049: only space.key_get, space.key_install, project.list and project.set_space.
  "core/spacesSync.js": ["adapter . call ( method )"],
  // #746 selects tasks.attach or thread.attach. fileUploadRpc sends the same four Files upload methods.
  "core/attachmentUpload.js": ["call ( method )", "fileUploadRpc ( context )"],
  // #556: machineCall binds one device; its callers name literal transcription methods.
  // #557: ask(call) is each watcher's own literal read, given that caller.
  "core/transcriptionSettings.js": ["ask ( call )", "context . rpc ( ... asked )"],
  // #883 uses this local storage key to deduplicate TURN reminders. It makes no RPC.
  "core/turnReminder.js": ["producer `build.turnReminder:${account}`"],
  // #1890: The typed voice tools use the existing task, thread, review and filing resources.
  "core/voiceAgent/requestAnswers.js": ["voiceRpc ( target )"],
  "core/voiceAgent/dataReads.js": ["context . rpc ( method )", "voiceRpc ( target )", "voiceRpc ( target )", "voiceRpc ( target )", "voiceRpc ( { deviceId } )"],
  "core/voiceAgent/filing.js": ["recoveryRpc ( account )", "recoveryRpc ( account )", "voiceRpc ( entry )", "voiceRpc ( target )", "voiceRpc ( target )"],
  "core/voiceAgent/readTools.js": ["voiceRpc ( scope )"],
  // #2040: voiceRpc binds one device. Its calls are tasks.lookup or tasks.get, then taskStatusMove.js's
  // tasks.update, tasks.close and tasks.reopen.
  "core/voiceAgent/taskMoves.js": ["voiceRpc ( target )", "voiceRpc ( { deviceId } )"],
  // #2127: the call is tasks.assign.
  "core/voiceAgent/taskAssign.js": ["voiceRpc ( target )"],
  // #2040: readPages takes a project, not a method. rpc(method) passes on what syncTaskPhases.js asks:
  // tasks.columns and tasks.list.
  "core/voiceAgent/wholeTaskList.js": ["readPages ( target )", "rpc ( method )", "voiceRpc ( { deviceId } )"],
  // #1888: The ticket is presented as a Voice WebSocket subprotocol.
  // #2087: The Voice socket sends the diagnostic stop or revoke frame.
  "core/voiceAgent/wss.js": ["producer `build.debug.${reason}`", "producer `ticket.${ticket}`"],
  // S2.5: exact project.delete / environment.delete, using the saved params and operationId.
  "core/settingsDeletion.js": ["callRpc ( method )"],
  // #1073: transparent refusal observation; concrete methods stay owned by
  // the task/project callers. No selectors or dispatch arguments are changed.
  "core/archivedProjectView.js": ["callRpc ( ... args )"],
  // #1073: mountSourceCards supplies exactly project.update_source,
  // project.remove_source and project.sync_source. SOURCE_METHODS maps these
  // to their environment equivalents, replacing project_id with environment_id.
  "sheets/environmentSettings.js": ["callRpc ( SOURCE_METHODS [ method ] )"],
  // #1065: all existing source/read methods pass through; four source writes gain an ownership fence.
  "core/sourceOwnership.js": ["callRpc ( method )", "callRpc ( method )"],
  "sheets/projectSettings.js": ["guardProjectSourceRpc ( deviceId )"],
  // Uses the same project source guard for the route-owned controls.
  "views/projectSettingsSources.js": ["callRpc ( method )", "guardProjectSourceRpc ( deviceId )", 'producer "project."'],
  "connection.js": [
    "context . rpc ( ... asked )",
    "session . call ( method )"
  ],
  "core/adoption.js": [
    "call ( method )",
    "runCall ( method )"
  ],
  "core/agentRail.js": [
    // #949: the editor receives the current call for agent.rename.
    // Secret draft dispatch expands only to secrets.create and secrets.revoke.
    ". currentCall ( ) ( ... args )",
    ". currentCall ( ) ( method )",
    ". currentCall ( ) ( method )",
    ". currentCall ( ) ( method )",
    ". currentCall ( ) ( method )",
    "context . call ( ... args )"
  ],
  "core/agentSurfacesModel.js": [
    "producer \"build.agentSurfaces.open.\""
  ],
  "core/bridgeApi/v1/index.js": [
    "call ( ... args )"
  ],
  "core/bridgeApi/v1/writeMethods.js": [
    "producer \"changes.\"",
    "producer \"rtc.\"",
    "producer \"space.\"",
    "producer \"transcription.\""
  ],
  "core/bridgeUpdatePanel.js": [
    "callRpc ( method )"
  ],
  // cacheSync.js:2465 readReviews forwards tasks.review.get/diff (in addition to the existing read adapters).
  "core/cacheSync.js": [
    "ask ( request . method )",
    "callWhileActive ( method )",
    "callWhileActive ( method )",
    "callWhileActive ( method )",
    "callWhileActive ( method )",
    "callWhileActive ( method )",
    "callWhileActive ( method )",
    "context . call ( method )",
    "context . call ( verb )",
    "projectTerminalRpc ( method )"
  ],
  "core/changeEvents.js": [
    "call ( method )"
  ],
  "core/changesReview.js": [
    ") . call ( view )"
  ],
  "core/chatRepository.js": [
    // The current greeting and the legacy fallback both resolve to thread.operation.
    ". currentCall ( ) ( ledger . statusMethod )",
    "mutate ( fresh )"
  ],
  "core/compactionCache.js": [
    "context . call ( job . method )"
  ],
  "core/composeView.js": [
    "homeCall ( method )"
  ],
  "core/consoleModel.js": [
    "producer \"build.console.reopen.\"",
    "producer \"build.console.size.\""
  ],
  "core/conversationCompaction.js": [
    "ask ( entityId )"
  ],
  "core/deviceContexts.js": [
    "? transport ( ) ( ... asked )",
    // #979: native keeps project.ensure_conversation or workspace.ensure_conversation.
    // Project defaults can require a separate literal settings.get on a cache miss.
    "call ( ... native )",
    // Guarded task-secret and management dispatch reuse the current device caller.
    "call ( method )",
    "call ( method )",
    "context . rpc ( ... asked )",
    "producer \"tasks.waiting_on.\"",
    // The current device greeting gates the four settings calls.
    "producer \"webhooks.\"",
    "return transport ( ) ( ... asked )",
    "return transport ( ) ( ... asked )",
    "return transport ( ) ( ... asked )",
    "return transport ( ) ( ... asked )",
    "return transport ( ) ( ... asked )",
    // #1464: the gated ask dismissal forwards tasks.dismiss_ask.
    "return transport ( ) ( ... asked )"
  ],
  "core/filesUploadActions.js": [
    "callRpc ( entry . method )"
  ],
  "core/filesUploads.js": [
    "fileUploadRpc ( contextFor ( deviceId ) )"
  ],
  // #276: HISTORY_METHOD is the mapped device.metrics_history.
  "core/deviceMetricHistory.js": [
    "ask ( deviceId )",
    "context . call ( HISTORY_METHOD )"
  ],
  // #275: METHOD is the mapped device.metrics.
  "core/deviceMetricsRefresh.js": [
    "ask ( deviceId )",
    "context . rpc ( METHOD )"
  ],
  // #929: local dialog calls. List, test, add, edit, disable and remove are
  // sealed payloads for connections.setup. No action selects an RPC method.
  "core/directHttpsEditor.js": [
    "call ( payload )",
    'dialog . call ( { action : "list" } )',
    "view . call ( payload )",
    "view . call ( testRequest )"
  ],
  "core/fileUploadRpc.js": [
    "callRpc ( method )"
  ],
  "core/fileUploads.js": [
    "context . rpc ( method )"
  ],
  "core/gitPane.js": [
    ") . call ( view )",
    "callRpc ( `git.${kind}` )",
    "callRpc ( method )",
    "producer `git.${kind}`",
    "readCheckoutRecord ( kind )",
    "readCheckoutRecord ( kind )",
    "syncActionRpc ( optionId )"
  ],
  "core/httpDesktopTerminal.js": [
    // The finite native terminal IPC forwards the WSS v1 methods, including
    // ping. The terminal methods retain their existing REST exclusions.
    "call ( method )"
  ],
  "core/httpSession.js": [
    "adapter . call ( method )",
    "call ( method )"
  ],
  // #1622: creationCall binds the selected device. The agent form uses
  // agent.add directly, and workspace.create in inboxCreateWorkspace.js. The two local verb constants
  // are workspace.ensure_conversation and project.ensure_conversation.
  "core/inboxCreate.js": ["creationCall ( project . deviceId )"],
  "core/inboxCreateAgent.js": ["call ( verb )", "call ( verb )"],
  // The existing task composer owns tasks.attach and tasks.create.
  "core/inboxCreateTaskPanel.js": ["creationCall ( project . deviceId )"],
  "core/inboxDevices.js": [
    "context . rpc ( ... asked )"
  ],
  // #345: taskVerb sends the literal method its verb table entry names, through dispatchTaskAction.
  "core/inboxRowActions.js": ["call ( method )"],
  "core/isolation.js": [
    "callRpc ( target . rpc )"
  ],
  "core/markdownFences.js": [
    "producer `code.${label}`"
  ],
  "core/optimistic.js": [
    "call ( handle )"
  ],
  "core/pathProbe.js": [
    "ask ( method )"
  ],
  "core/projectChangesRpc.js": [
    "context . rpc ( method )"
  ],
  "core/projectConsole.js": [
    "mutate ( held )",
    "mutate ( held ?. tabs || [ ] )"
  ],
  // #277: ask() sends the literal its caller names: project.activity, project.activity_commits (three
  // callers), git.show, project.disk and project.measure_disk.
  "core/projectDetails/records.js": [
    "ask ( place )",
    "ask ( place )",
    "ask ( place )",
    "ask ( place )",
    "ask ( place )",
    "ask ( place )",
    "ask ( place )"
  ],
  "core/projectFilesRpc.js": [
    "context . rpc ( method )",
    "context . rpc ( method )",
    "context . rpc ( method )"
  ],
  // #721: fileRpc forwards the four literal fs methods above through the folder's device.
  "core/projectPages/files.js": [
    "context . rpc ( method )",
    "fileRpc ( folder . deviceId )",
    "rpc ( method )"
  ],
  // #410: project.library, project.page and project.asset_read, each named literally.
  "core/projectPages/records.js": [
    "ask ( place )",
    "ask ( place )",
    "ask ( place )"
  ],
  // #410: the one send behind every ask() above and in projectDetails/records.js.
  "core/projectRecords.js": [
    "context . rpc ( method )"
  ],
  "core/projectTerminalRpc.js": [
    "call ( method )"
  ],
  "core/scopedCompactionEditor.js": [
    "callRpc ( scopes [ scope ] . method )"
  ],
  // Staged snapshot pages only dispatch sync.snapshot.
  "core/scopedSyncEngine.js": [
    "readPages ( entry )"
  ],
  "core/session.js": [
    "adapter . call ( method )",
    "call ( start )",
    "createSessionRpc ( { transport , ... minted , bridgeEpoch , noCarrier : ( ) => new Error ( \"your device went offline\" ) , } )",
    "greetingGate . call ( ( ) => { const refusal = compactionWriteError ( method , params , adapter ?. capabilities . compaction ?. harnessThresholds , adapter ?. capabilities . compaction ?. harnessDefault ) ; if ( refusal ) throw new ApiError ( refusal . code , refusal . message ) ; return adapter . call ( method , params , options ) ; } )",
    "rpc . call ( method )"
  ],
  "core/sessionRpc.js": [
    "call ( method )",
    "producer \"rtc.\"",
    "producer \"writes.\""
  ],
  "core/sessionSwitch.js": [
    "producer \"rtc.\""
  ],
  // #1034: ask(reading) dispatches the environment.list consumer.
  "core/syncLists.js": [
    "ask ( context )",
    "ask ( reading )"
  ],
  "core/syncSuccessors.js": [
    "producer \"tasks.\"",
    "producer \"thread.\""
  ],
  // taskAggregateReads.js:121 dispatches contract.method: tasks.counts (:132) or tasks.lookup (:140).
  // The conversation host asks for another animation frame to put focus back.
  "core/conversationHost.js": ["ask ( FOCUS_FRAMES )", "ask ( framesLeft - 1 )"],
  // Shared by the full task page and Inbox chat. Calls are tasks.read_through,
  // tasks.dismiss_ask or the task metadata writer's update, close and reopen.
  "core/taskActionDispatch.js": ["authority . callRpc ( method )"],
  // The task's own message saves its body and checklist through taskBodyWrites.js: tasks.update only.
  "core/taskChatMessage.js": ["state . callRpc ( ... args )"],
  // Task body editor dispatches tasks.update. The transcript reader only
  // dispatches tasks.attachment, scoped to the current task.
  "core/taskChatReads.js": ["state . callRpc ( ... args )"],
  "core/taskChatTranscript.js": ["state . callRpc ( ... args )"],
  "core/taskAggregateReads.js": [
    "callRpc ( contract . method )"
  ],
  "core/taskBodyWrites.js": [
    "producer `build.taskChecklist:${JSON.stringify([deviceId, projectId, taskId])}`"
  ],
  // taskCountReaderRuntime.js:31 forwards createTaskAggregateReader calls to tasks.counts.
  "core/taskCountReaderRuntime.js": [
    "context . rpc ( ... args )"
  ],
  // taskFilterChoices.js:133,143 call the local pagination helper; :106 sends tasks.filterChoices.
  "core/taskFilterChoices.js": [
    "ask ( next )",
    "ask ( { ... next , cursor : held . next_cursor } )"
  ],
  // taskPaneSummaryReads.js:70,108 refresh/page the filter choices reader (tasks.filterChoices).
  "core/taskPaneSummaryReads.js": [
    "ask ( reader )",
    "ask ( reader )"
  ],
  // taskReferenceLookups.js:164 forwards createTaskLookupReader calls to tasks.lookup.
  "core/taskReferenceLookups.js": [
    "context . rpc ( ... args )"
  ],
  "core/taskReviewCache.js": [
    "mutate ( verb )",
    "mutateRpc ( `tasks.review.${verb}` )",
    "producer `tasks.review.${verb}`",
    "reviewMutationRpc ( scope . deviceId )"
  ],
  // taskReviewChanges.js:243 reads shared patch bodies at :247. The adapter at :265 reads listings at :351,371.
  "core/taskReviewChanges.js": [
    "reviewMutationRpc ( deviceId )",
    "reviewMutationRpc ( scope . deviceId )"
  ],
  "core/taskReviewLifecycle.js": [
    "repository . mutate ( verb )"
  ],
  // taskReviewReads.js:74,151 create adapters for tasks.review.diff at :102,140.
  "core/taskReviewReads.js": [
    "reviewMutationRpc ( deviceId )",
    "reviewMutationRpc ( scope . deviceId )"
  ],
  "core/taskReviewSupport.js": [
    "callRpc ( ... asked )",
    "callRpc ( ... asked )",
    "context . rpc ( ... asked )",
    "reviewRpc ( context )"
  ],
  // taskSummaryReader.js:68,79 call the local pagination helper; :28 sends tasks.list.
  "core/taskSummaryReader.js": [
    "ask ( next )",
    "ask ( { ... next , contentRead , cursor : held . next_cursor } )"
  ],
  "core/taskSecretForm.js": [
    // This form dispatches only tasks.create, tasks.update or tasks.comment.
    // The build.taskSecretForm prefix names a local Web Lock.
    "call ( taskSecretMethod [ target ] )",
    'producer `build.taskSecretForm:${JSON.stringify(address)}`',
  ],
  // taskSubtaskActions.js send(): tasks.update for a placement, tasks.create for Add sub-task.
  "core/taskSubtaskActions.js": [
    "call ( method )"
  ],
  "core/taskWaitingOnActions.js": [
    "call ( method )"
  ],
  "core/terminalWebSocket.js": [
    // Slice A's terminal-websocket-v1.json pins the exact WSS call allowlist:
    // term.create, term.attach, term.input, term.resize, term.ack, term.close,
    // agent.attach, and ping. The manifest already excludes the seven terminal
    // methods and maps REST ping to GET /v1/health.
    "call ( method )",
    // Ticket subprotocol offer for the WSS handshake. It produces no RPC method.
    "producer `ticket.${ticket.token}`"
  ],
  "core/trackerPages.js": [
    "ask ( asked )"
  ],
  // Watch retains its page authority. Read-through and metadata use taskActionDispatch.
  "core/trackerTaskPage.js": [
    "authority . callRpc ( method )",
    "state . callRpc ( ... args )",
    // Body and Sub-tasks keep their existing calls (including tasks.update and tasks.create).
    "state . callRpc ( method )",
    "state . callRpc ( method )"
  ],
  // #1228: the Later tab's Promote (tasks.update through core/taskSubtaskActions.js).
  "core/trackerTasksPane.js": [
    "state . callRpc ( ... args )"
  ],
  "core/watchedTaskFollower.js": [
    "context . rpc ( method )"
  ],
  "core/watchToggle.js": [
    "call ( watchingNow ? request . watch : request . unwatch )"
  ],
  "core/workspaceReviewEntry.js": [
    "context . rpc ( ... asked )"
  ],
  "core/writeOperations.js": [
    "call . call ( method )",
    "raw ( method )",
    "raw ( nextMethod )",
    "raw ( row . request . method )"
  ],
  "sheets/workspaceSettings.js": [
    "callRpc ( method )"
  ],
  "terminal/manager.js": [
    // Source guards forward only the pane verb. Roster reads use the REST term.list route.
    ") . rpc ( method )",
    "call ( method )",
    "context . rpc ( method )",
    "projectTerminalRpc ( method )"
  ],
  "terminal/paneSession.js": [
    // The terminal manager supplies the scoped call adapter.
    "call ( method )"
  ],
  "terminal/session.js": [
    // RTC uses the encrypted terminal RPC session.
    "_call ( method )",
    "_userCall ( method )",
    "createSessionRpc ( { transport : this . transport , sessionId , sessionKeyB64 , deviceId , bridgeEpoch , noCarrier : ( ) => new TerminalSocketLost ( this . _closed ? \"closed\" : \"disconnected\" ) , } )",
    "rpc . call ( method )",
    "this . _call ( verb )",
    "this . _userTerminalRpc ( this . deviceId )"
  ],
  "terminal/webSocketBinding.js": [
    // The carrier validates the WSS method allowlist.
    "call ( carrier )",
    "carrier . call ( method )"
  ],
  "terminal/webSocketSession.js": [
    // Interactive calls use the WSS allowlist. The pane roster uses REST.
    "_binding . call ( attempt . carrier )",
    "_binding ?. call ( attempt . carrier )",
    "binding . call ( attempt . carrier )",
    "binding . call ( carrier )",
    "this . _userTerminalRpc ( deviceId )",
    "this . _userTerminalRpc ( deviceId )",
    "this . _userTerminalRpc ( entry . deviceId )"
  ],
  "views/deviceProjects.js": [
    "creationCall ( chosenId )"
  ],
  "views/deviceSettings.js": [
    // The webhook panel forwards through knownDeviceContext(deviceId).
    ") . rpc ( ... asked )"
  ],
  // #672: the project list in a device's settings asks project.list and project.create here.
  "views/deviceSettings/projects.js": [
    ") . rpc ( ... asked )"
  ],
  // #2060: the active settings opening forwards its existing mapped calls. The catalog still uses models.list through its device context.
  "views/deviceSettings/settingsConnection.js": [
    "opened . call ( ... asked )"
  ],
  "views/projectChanges.js": [
    "projectChangesRpc ( context )"
  ],
  "views/projectView.js": [
    "projectFilesRpc ( state . context )"
  ],
  // The two workspace actions dispatch workspace.finish and workspace.reclaim.
  // #403: moved with the list from views/projectView.js; both sites are unchanged.
  "views/projectWorkspaces.js": [
    "archiveView . callRpc ( `workspace.${action}` )",
    "producer `workspace.${action}`"
  ],
  // #1073: legacy plan calls transparently pass through the mounted archive
  // boundary once their cached project is known; argument lists are unchanged.
  "views/taskView.js": ["archiveView . callRpc ( ... args )", "context . rpc ( ... args )"],
  "views/workspaceView.js": [
    "context . rpc ( method )",
    "context . rpc ( method )",
    "workspaceResultRpc ( state )"
  ],
  "views/worktreeReview.js": [
    "adopting . runCall ( method )"
  ]
};

const helper = /^(?:rpc|call|callRpc|ask|signal|callWhileActive|askBridge|homeCall|targetCall|askDevice|creationCall|mutateRpc|mutate|readPages|readCheckoutRecord|raw|runCall|_call|_userCall)$/;

function cookedString(raw) {
  return raw.replace(/\\(?:u\{[\da-fA-F]+\}|u[\s\S]{4}|x[\s\S]{2}|\r\n|[\s\S])/g, (escaped) => {
    const value = escaped.slice(1);
    if (value.startsWith("u{") || value.startsWith("u") || value.startsWith("x")) {
      const hex = value.startsWith("u{") ? value.slice(2, -1) : value.slice(1);
      assert.match(hex, /^[\da-fA-F]+$/, `unreviewed string escape ${escaped}`);
      const point = Number.parseInt(hex, 16);
      assert.ok(point <= 0x10ffff, `invalid Unicode point ${escaped}`);
      return String.fromCodePoint(point);
    }
    return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "", "\r": "", "\r\n": "" })[value] ?? value;
  });
}

// A small lexical scanner, not a JavaScript AST: strings, template expression
// bodies, comments and regexes are handled so HTML/comments cannot invent call
// sites. Template expressions get their own token stream for nested calls.
function scan(source) {
  const streams = [], literals = [];
  let cursor = 0;
  const pushString = (tokens, start, quote) => {
    cursor++;
    while (cursor < source.length && source[cursor] !== quote) {
      cursor += source[cursor] === "\\" ? 2 : 1;
    }
    cursor++;
    const value = cookedString(source.slice(start + 1, cursor - 1));
    const token = { kind: "string", value, start, end: cursor };
    tokens.push(token); literals.push(token);
  };
  function code(nested = false) {
    const tokens = [];
    streams.push(tokens);
    let braces = 0;
    while (cursor < source.length) {
      const start = cursor, char = source[cursor], next = source[cursor + 1];
      if (/\s/.test(char)) { cursor++; continue; }
      if (char === "/" && next === "/") {
        cursor = source.indexOf("\n", cursor);
        if (cursor < 0) cursor = source.length;
        continue;
      }
      if (char === "/" && next === "*") {
        const end = source.indexOf("*/", cursor + 2);
        assert.notEqual(end, -1, "unterminated source comment");
        cursor = end + 2; continue;
      }
      if (char === '"' || char === "'") { pushString(tokens, start, char); continue; }
      if (char === "`") {
        cursor++;
        let dynamic = false;
        while (cursor < source.length && source[cursor] !== "`") {
          if (source[cursor] === "\\") { cursor += 2; continue; }
          if (source[cursor] === "$" && source[cursor + 1] === "{") {
            dynamic = true; cursor += 2; code(true); continue;
          }
          cursor++;
        }
        cursor++;
        const raw = source.slice(start, cursor);
        const token = { kind: dynamic ? "template" : "string", value: dynamic ? raw : cookedString(raw.slice(1, -1)), start, end: cursor };
        tokens.push(token);
        if (!dynamic) literals.push(token);
        continue;
      }
      // A regex can contain quotes or comment-looking characters. Recognize
      // expression-start positions used by this source tree.
      const previous = tokens.at(-1)?.value;
      if (char === "/" && (!previous || /^(?:[=(,:!\[?{;]|return|=>|&&|\|\|)$/.test(previous))) {
        cursor++;
        let inClass = false;
        while (cursor < source.length) {
          const part = source[cursor++];
          if (part === "\\") { cursor++; continue; }
          if (part === "[") inClass = true;
          if (part === "]") inClass = false;
          if (part === "/" && !inClass) break;
        }
        while (/[a-z]/i.test(source[cursor] || "")) cursor++;
        tokens.push({ kind: "regex", value: source.slice(start, cursor), start, end: cursor });
        continue;
      }
      if (nested && char === "}" && braces === 0) { cursor++; return; }
      if (char === "{") braces++;
      if (char === "}") braces--;
      const word = /^[A-Za-z_$][\w$]*/.exec(source.slice(cursor));
      const operator = /^(?:\.\.\.|=>|\?\.|&&|\|\||===|!==|==|!=)/.exec(source.slice(cursor));
      const value = word?.[0] || operator?.[0] || char;
      cursor += value.length;
      tokens.push({ kind: word ? "word" : "symbol", value, start, end: cursor });
    }
  }
  code();
  return { streams, literals };
}

function firstArgument(tokens, opening, position = 0) {
  const argument = [];
  let depth = 0;
  for (let index = opening + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (!depth && token.value === ")") break;
    if (!depth && token.value === ",") {
      if (!position) break;
      position--; argument.length = 0; continue;
    }
    if (["(", "[", "{"].includes(token.value)) depth++;
    if ([")", "]", "}"].includes(token.value)) depth--;
    argument.push(token);
  }
  return argument;
}

const fingerprint = (source) => createHash("sha256").update(source).digest("hex");
const tokenText = ({ kind, value }) => kind === "string" ? JSON.stringify(value) : value;

function metadataUse(tokens, index) {
  let start = index, end = index;
  while (start > 0 && tokens[start - 1].value !== ";") start--;
  while (end < tokens.length && tokens[end].value !== ";") end++;
  const statement = JSON.stringify(tokens.slice(start, end + 1).map(({ kind, value }) => [kind, value]));
  const context = `${tokens.slice(Math.max(0, index - 3), index).map(tokenText).join(" ")} [${JSON.stringify(tokens[index].value)}] ${tokens.slice(index + 1, index + 4).map(tokenText).join(" ")}`;
  return [tokens[index].value, context, fingerprint(statement)];
}

function consumers(source, file) {
  const { streams } = scan(source);
  // Namespace lists cannot be used here: an indirect producer can introduce
  // a new resource family while leaving context.call(method) unchanged.
  const methods = new Set(), methodUses = [], usedMetadata = [], dynamic = [];
  const remaining = new Map();
  for (const use of metadataUses[file] || []) {
    const key = JSON.stringify(use);
    remaining.set(key, (remaining.get(key) || 0) + 1);
  }
  let hasRpcCalls = false;
  for (const tokens of streams) {
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.kind === "string" && methodShape.test(token.value)) {
        const use = metadataUse(tokens, index), key = JSON.stringify(use);
        if (remaining.get(key)) {
          remaining.set(key, remaining.get(key) - 1);
          usedMetadata.push(use);
        } else {
          methods.add(token.value);
          methodUses.push(use);
        }
      }
      // Track method-shaped producers even when a later call only names the
      // variable. Prefix fragments also cover the common "family." + verb
      // construction. These entries are reviewed independently of call sites.
      if (token.kind === "template" && /^`[a-z][\w]*\.[^\s`]*\$\{/.test(token.value)) {
        dynamic.push(`producer ${token.value}`);
      }
      if (token.kind === "string" && /^[a-z][\w]*(?:\.[A-Za-z][\w]*)*\.$/.test(token.value)) {
        dynamic.push(`producer ${JSON.stringify(token.value)}`);
      }
      if (token.value !== "(") continue;
      const name = tokens[index - 1]?.value;
      const returnedCall = name === ")" && tokens[index - 2]?.value === "(";
      const reviewSubmit = name === "submit" && ["core/taskReviewControls.js", "core/taskReviewLifecycle.js"].includes(file);
      const selected = helper.test(name || "") || /Rpc$/.test(name || "") || returnedCall || reviewSubmit;
      if (!selected || tokens[index - 2]?.value === "function") continue;
      hasRpcCalls = true;
      const afterContext = ["callWhileActive", "askBridge", "raw", "projectTerminalRpc"].includes(name)
        || name === "ask" && ["core/cacheSync.js", "core/syncTaskPhases.js"].includes(file)
        || name === "call" && tokens[index - 3]?.value === "call";
      const argument = firstArgument(tokens, index, Number(afterContext));
      if (!argument.length) continue;
      if (argument.length === 1 && argument[0].kind === "string") {
        const value = name === "mutate" || reviewSubmit ? `tasks.review.${argument[0].value}` : argument[0].value;
        if (methodShape.test(value)) methods.add(value);
        continue;
      }
      const member = [".", "?."].includes(tokens[index - 2]?.value);
      const before = tokens.slice(Math.max(0, index - (returnedCall ? 4 : member ? 3 : 1)), index).map(({ value }) => value).join(" ");
      dynamic.push(`${before} ( ${argument.map(({ kind, value }) => kind === "string" ? JSON.stringify(value) : value).join(" ")} )`);
    }
  }
  return { methods, methodUses, dynamic: dynamic.sort(), metadataUses: usedMetadata, hasRpcCalls, sourceFingerprint: fingerprint(source) };
}

function stagedConsumerCovered(file, method, uses) {
  const expected = (stagedConsumerExclusions[file] || []).filter(({ use }) => use[0] === method).map(({ use }) => use);
  const actual = uses.filter(([literal]) => literal === method);
  return expected.length > 0 && JSON.stringify(actual) === JSON.stringify(expected);
}

// The browser lifecycle sends direct HTTP requests outside the resource map.
// #1888 requests the Voice ticket on the verified Opening. #2240 uses the
// application binding for watch control and caches the authorized v2 views.
const browserLifecycleSources = new Set([
  "core/httpBrowserEndpoint.js", "core/httpSse.js", "core/httpDeviceConnection.js",
  "core/liveProjectedView.js", "core/liveTaskTimeline.js",
  "core/rtcResourceV2.js", "core/voiceAgent/browserAccess.js",
]);

function requiresSourceReview(record, file) {
  return record.methods.size > 0 || record.hasRpcCalls || record.dynamic.length > 0
    || Object.hasOwn(metadataUses, file) || browserLifecycleSources.has(file);
}

async function sources(directory = new URL("spa/src/", root), prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = new URL(entry.name, directory);
    if (entry.isDirectory()) files.push(...await sources(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`));
    else if (entry.name.endsWith(".js")) files.push({ file: `${prefix}${entry.name}`, source: await readFile(file, "utf8") });
  }
  return files.sort((left, right) => left.file.localeCompare(right.file));
}

test("environment.list is a mapped resource without a staged consumer exclusion", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  const operation = manifest.operations.find(({ method }) => method === "environment.list");
  assert.equal(operation?.verb, "GET");
  assert.equal(operation?.path, "/v1/environments");
  assert.equal(operation?.requires_events, false);
  for (const exclusions of Object.values(stagedConsumerExclusions)) {
    assert.ok(exclusions.every(({ use: [method] }) => method !== "environment.list"));
  }
});


test("literal collection finds unknown methods without a registry intersection", () => {
  const found = consumers('context.rpc("new_family.future"); callRpc("agent.start"); context.call("thread.page");', "synthetic.js");
  assert.deepEqual([...found.methods].sort(), ["agent.start", "new_family.future", "thread.page"]);
});

test("escaped quoted and static template literals retain their actual method names", () => {
  const cases = [
    String.raw`context.call("novel\u002eaction");`,
    String.raw`const method = "novel\x2eaction"; context.call(method);`,
    String.raw`const method = "novel\u{2e}action"; context.call(method);`,
    'context.call(`novel\\u002eaction`);',
  ];
  for (const source of cases) assert.ok(consumers(source, "synthetic.js").methods.has("novel.action"), source);
});

test("indirect producers in new namespaces remain coverage requirements", () => {
  const known = consumers('const method = "agent.start"; context.call(method);', "synthetic.js");
  const novel = consumers('const method = "novel.action"; context.call(method);', "synthetic.js");
  assert.deepEqual(novel.dynamic, known.dynamic, "the dispatch expression stays unchanged in this regression");
  assert.deepEqual([...novel.methods], ["novel.action"]);
  const covered = new Set(["agent.start"]);
  assert.deepEqual([...novel.methods].filter((method) => !covered.has(method)), ["novel.action"]);
});

test("metadata labels reused as direct or indirect methods remain consumers", () => {
  for (const [file, values] of Object.entries(metadataUses)) {
    for (const [value] of values) {
      const quoted = JSON.stringify(value);
      assert.ok(consumers(`context.call(${quoted});`, file).methods.has(value), `${file}: direct ${value}`);
      assert.ok(consumers(`const method = ${quoted}; context.call(method);`, file).methods.has(value), `${file}: indirect ${value}`);
      assert.ok(consumers(`const descriptor = { method: ${quoted} }; context.call(descriptor.method);`, file).methods.has(value), `${file}: descriptor ${value}`);
      assert.ok(consumers(`const method = condition ? ${quoted} : "board.list"; context.call(method);`, file).methods.has(value), `${file}: ternary ${value}`);
      assert.ok(consumers(`const method = \`${value}\`; context.call(method);`, file).methods.has(value), `${file}: template ${value}`);
      assert.ok(consumers(`const method = ${quoted} + suffix; context.call(method);`, file).methods.has(value), `${file}: prefix ${value}`);
    }
  }
});

test("an existing metadata use does not suppress another same-valued producer", async () => {
  const file = "core/cacheSync.js";
  const source = await readFile(new URL(`spa/src/${file}`, root), "utf8");
  assert.ok(!consumers(source, file).methods.has("build.cacheSync"));
  const changed = `${source}\nconst method = "build.cacheSync"; context.call(method);`;
  assert.ok(consumers(changed, file).methods.has("build.cacheSync"));
});

test("copying an audited metadata occurrence cannot reuse its finite exemption", async () => {
  const file = "appState.js";
  const source = await readFile(new URL(`spa/src/${file}`, root), "utf8");
  assert.ok(!consumers(source, file).methods.has("build.selectedDeviceId"));
  assert.ok(consumers(`${source}\n${source}`, file).methods.has("build.selectedDeviceId"));
});

test("metadata aliases and compound producers require review even when dispatch stays identical", async () => {
  const file = "core/cacheSync.js";
  const source = await readFile(new URL(`spa/src/${file}`, root), "utf8");
  const before = consumers(`${source}\nconst method = "board.list"; context.call(method);`, file);
  const producers = [
    'const method = SYNC_LOCK;',
    'const descriptor = { method: SYNC_LOCK }; const method = descriptor.method;',
    'const method = condition ? SYNC_LOCK : "board.list";',
    'const method = `${SYNC_LOCK}`;',
    'const method = SYNC_LOCK + suffix;',
  ];
  for (const producer of producers) {
    const after = consumers(`${source}\n${producer} context.call(method);`, file);
    assert.deepEqual([...after.methods].sort(), [...before.methods].sort(), producer);
    assert.deepEqual(after.dynamic, before.dynamic, producer);
    assert.notEqual(after.sourceFingerprint, before.sourceFingerprint, `source review must catch ${producer}`);
  }
});

test("new recognized helper-call and producer files cannot disappear from source review", () => {
  const file = "new-resource-module.js";
  for (const source of ['context.call("undotted");', 'const method = "novel.action";', 'context.call(computed);']) {
    const record = consumers(source, file);
    assert.ok(requiresSourceReview(record, file), source);
    assert.ok(!Object.hasOwn(sourceFingerprints, file));
  }
});

test("indirect template and concatenation producers are inventoried independently of dispatch", () => {
  const known = consumers('const method = `agent.${action}`; context.call(method);', "synthetic.js");
  const novel = consumers('const method = `novel.${action}`; context.call(method);', "synthetic.js");
  assert.notDeepEqual(novel.dynamic, known.dynamic);
  const concatenated = consumers('const method = "novel." + action; context.call(method);', "synthetic.js");
  assert.ok(concatenated.dynamic.some((site) => site.includes('"novel."')));
});

test("comments and regexes do not invent consumers; nested template calls do", () => {
  const found = consumers('// rpc("fake.comment")\nconst r = /"fake.regex"/; const html = `x ${rpc("capture.get")}`;', "synthetic.js");
  assert.deepEqual([...found.methods], ["capture.get"]);
  assert.notDeepEqual(consumers('rpc(`git.${kind}`)', "synthetic.js").dynamic, consumers('rpc(`git.${other}`)', "synthetic.js").dynamic);
});

test("review suffix dispatch expands new literal verbs instead of dropping them", () => {
  assert.ok(consumers('repository.mutate("future_action", params)', "synthetic.js").methods.has("tasks.review.future_action"));
  assert.ok(consumers('submit("future_action", params)', "core/taskReviewLifecycle.js").methods.has("tasks.review.future_action"));
});

test("git template dispatch retains its reviewed status/log expansion", async () => {
  const source = await readFile(new URL("spa/src/core/gitPane.js", root), "utf8");
  const normalized = scan(source).streams[0].map(({ kind, value }) => kind === "string" ? JSON.stringify(value) : value).join(" ");
  assert.ok(normalized.includes('forceRefresh = async ( kinds = [ "status" , "log" ] , checkOnly = false , active = alwaysActive ) =>'), "Review the new default git kind expansion");
  assert.ok(normalized.includes('[ "status" , "log" ] . map ( ( kind ) => kinds . includes ( kind ) ? readCheckoutRecord ( kind ) : null )'), "Review the new dynamic git kind expansion");
});

test("greeting-selected operation status retains the reviewed thread.operation contract", async () => {
  const source = await readFile(new URL("spa/src/core/chatRepository.js", root), "utf8");
  const normalized = scan(source).streams[0].map(({ kind, value }) => kind === "string" ? JSON.stringify(value) : value).join(" ");
  assert.ok(normalized.includes('const statusMethod = typeof offered ?. status_method === "string" && offered . status_method ? offered . status_method : "thread.operation" ;'), "Review the operation-status method producer and expand coverage for any new contract");
  const greeting = await readFile(new URL("bridge/src/app/runtime/terminals.rs", root), "utf8");
  assert.match(greeting, /"status_method"\s*:\s*"thread\.operation"/, "Expand coverage when the bridge advertises a different operation status method");
});

test("every SPA resource reference is mapped or explicitly excluded", async () => {
  const manifestPath = new URL("fixtures/api/http/resource-manifest.json", root);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(Array.isArray(manifest.operations), `${fileURLToPath(manifestPath)}: operations must be an array`);
  assert.ok(Array.isArray(manifest.exclusions), "manifest exclusions must be an array");
  const covered = new Set([...manifest.operations, ...manifest.exclusions].map((operation) => operation.method));
  const registry = await readFile(new URL("bridge/src/api/v2/tasks.rs", root), "utf8");
  const declarations = await readFile(new URL("bridge/src/api/v2/mod.rs", root), "utf8");
  for (const [constant, id, path] of v2TaskRoutes) {
    assert.ok(registry.includes(`path: "${path}"`));
    assert.ok(registry.includes(`id: ${constant}`));
    assert.ok(declarations.includes(`${constant}: &str = "${id}"`));
  }
  assert.ok(declarations.includes(`REQUEST_FRAMING_CAPABILITY: &str = "${v2FrameCapability}"`));
  const threads = await readFile(new URL("bridge/src/api/v2/threads.rs", root), "utf8");
  const views = await readFile(new URL("bridge/src/api/v2/event_views.rs", root), "utf8");
  assert.ok(threads.includes('path: "/v2/threads/{thread}/messages"'));
  assert.ok(views.includes('path: "/v2/agents/{agent}"'));
  assert.ok(!views.includes('path: "/v2/tasks/{task}/timeline"'));
  assert.equal(manifest.operations.length + v2TaskRoutes.length + 2, 241);
  for (const [file, exclusions] of Object.entries(stagedConsumerExclusions)) {
    const source = await readFile(new URL(`spa/src/${file}`, root), "utf8");
    const { methodUses } = consumers(source, file);
    for (const { use: [method], reason } of exclusions) {
      assert.ok(reason.trim(), `${file}: ${method} needs a deferral reason`);
      assert.ok(!covered.has(method), `Remove staged exclusion now that the manifest covers ${method}`);
      assert.ok(stagedConsumerCovered(file, method, methodUses), `Review changed/missing staged occurrence: ${file}: ${method}`);
    }
  }
  const missing = [];
  for (const { file, source } of await sources()) {
    const { methods, methodUses } = consumers(source, file);
    for (const method of methods) {
      if (file === "core/taskListV2.js" && [v2TaskRoutes[0][1], v2FrameCapability].includes(method)) continue;
      if (file === "core/taskHistoryV2.js" && v2TaskRoutes.slice(1).some(([, id]) => id === method)) continue;
      if (!covered.has(method) && !stagedConsumerCovered(file, method, methodUses)) missing.push(`${file}: ${method}`);
    }
  }
  assert.deepEqual(missing.sort(), [], "Add resource routes or deliberate documented exclusions for these consumers");
});

test("dynamic method dispatch sites remain explicitly accounted for", async () => {
  const actual = {};
  for (const { file, source } of await sources()) {
    const { dynamic } = consumers(source, file);
    if (dynamic.length) actual[file] = dynamic;
  }
  assert.deepEqual(actual, dynamicSites, "Review new/changed dynamic sites and their concrete method expansion before updating this inventory");
});

test("metadata exemptions still match exactly the audited occurrences", async () => {
  const actual = {};
  for (const { file, source } of await sources()) {
    const record = consumers(source, file);
    if (record.metadataUses.length) actual[file] = record.metadataUses;
  }
  assert.deepEqual(actual, metadataUses, "Review changed/missing metadata uses; do not exempt all same-valued literals");
});

test("reviewed RPC and producer source requires explicit review when assignment edges change", async () => {
  const actual = {};
  for (const { file, source } of await sources()) {
    const record = consumers(source, file);
    if (requiresSourceReview(record, file)) actual[file] = record.sourceFingerprint;
  }
  assert.deepEqual(actual, sourceFingerprints, "Review changed/new RPC or producer source, including alias and assignment edges, before updating source fingerprints");
});

test("secrets metadata routes are explicit and sealed uploads are bounded", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  for (const [method, path] of [
    ["secrets.create", "/v1/secrets"],
    ["secrets.list", "/v1/secret-queries"],
    ["secrets.revoke", "/v1/secrets/{secret_id}/revocations"],
    ["secrets.audit", "/v1/secrets/{secret_id}/audit-queries"],
  ]) {
    const operation = manifest.operations.find((entry) => entry.method === method);
    assert.equal(operation?.verb, "POST", method);
    assert.equal(operation?.path, path, method);
    assert.equal(operation?.requires_events, false, method);
    if (method === "secrets.create") assert.equal(operation.requestMaxBytes, 65536);
  }
  assert.ok(!manifest.operations.some(({ method }) => method === "secrets.get"), "Value release has no public HTTP route");
});

test("management POST resources pin the typed HTTP examples", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  const openapi = JSON.parse(await readFile(new URL("fixtures/api/http/openapi.json", root), "utf8"));
  for (const [method, variants] of [
    ["secrets.inventory", ["agent", "environment"]],
    ["secrets.edit", ["edit_receipt_abandoned", "edit_receipt_accepted", "edit_receipt_outcome_unavailable"]],
    ["secrets.audit", ["historical_agent", "settings_move"]],
    ["secrets.revoke", ["historical_agent", "settings_move"]],
  ]) {
    const operation = manifest.operations.find((entry) => entry.method === method);
    assert.ok(operation, method);
    assert.deepEqual(operation.contract.examples, variants);
    const post = openapi.paths[operation.path].post;
    const body = post.requestBody.content["application/json"];
    for (const name of variants) {
      const { value } = body.examples[name];
      assert.ok(Object.keys(value).length, name);
      assert.ok(operation.pathParams.every((key) => !Object.hasOwn(value, key)), name);
      assert.equal(post.responses["200"].content["application/json"].examples[name].value.ok, true, name);
    }
  }
});

test("task secret detail is a named POST and legacy task detail stays path-only", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  const operation = (id) => manifest.operations.find(({ operationId }) => operationId === id);
  const path = "/v1/tasks/{task_id}/secret-detail-queries";
  assert.equal(operation("tasks_secretDetail")?.path, path);
  assert.equal(operation("tasks_secretDetail")?.verb, "POST");
  assert.deepEqual(operation("tasks_secretDetail")?.pathParams, ["task_id"]);
  assert.equal(operation("tasks_secretDetail")?.requires_events, false);
  assert.equal(operation("tasks_secretDetail")?.requestMaxBytes, 8192);
  assert.equal(operation("tasks_get")?.verb, "GET");
  assert.equal(operation("tasks_get")?.path, "/v1/tasks/{task_id}");
  assert.deepEqual(operation("tasks_get")?.queryParams, []);
  const openapi = JSON.parse(await readFile(new URL("fixtures/api/http/openapi.json", root), "utf8"));
  assert.deepEqual(openapi.paths[path].post.requestBody.content["application/json"].example, { limit: 2, timeline_anchor: "tc-01K5ZQ8M4T0J7WQ2R6X3YB9C4F" });
});

test("voice service discovery is an optional named POST with shared wire examples", async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(`fixtures/api/${path}`, root), "utf8"));
  const [manifest, openapi, optional, voices, voiceWire] = await Promise.all([
    read("http/resource-manifest.json"), read("http/openapi.json"), read("http/optional-operations.json"),
    read("voice/services.json"), read("v1/voice.services.list.json"),
  ]);
  const operation = manifest.operations.find(({ method }) => method === voices.list.method);
  assert.ok(operation);
  assert.equal(operation.operationId, "voice_services_list");
  assert.equal(operation.verb, "POST");
  assert.equal(operation.path, "/v1/voice-service-queries");
  assert.equal(operation.requires_events, false);
  assert.ok(optional.bridge_withheld.includes(operation.operationId));
  const post = openapi.paths[operation.path].post;
  assert.deepEqual(post.requestBody.content["application/json"].examples.wire.value, voices.list.params);
  const { wire, empty } = post.responses["200"].content["application/json"].examples;
  assert.deepEqual(wire.value.result, voiceWire.result);
  assert.deepEqual(voiceWire.voice_debug.optional_result_fields, ["debug_log_path"]);
  const { debug_log_path, ...legacyResult } = wire.value.result;
  assert.equal(typeof debug_log_path, "string");
  assert.deepEqual(legacyResult, voices.list.result);
  assert.deepEqual(empty.value.result, voices.empty.result);
});

test("agent rename is an optional PUT with only the name in the body", async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(`fixtures/api/http/${path}`, root), "utf8"));
  const [manifest, openapi, optional] = await Promise.all([
    read("resource-manifest.json"), read("openapi.json"), read("optional-operations.json"),
  ]);
  const path = "/v1/entities/{entity_id}/agents/{agent_id}/name";
  const operation = manifest.operations.find(({ operationId }) => operationId === "agent_rename");
  assert.equal(operation?.verb, "PUT");
  assert.equal(operation.path, path);
  assert.deepEqual(operation.pathParams, ["entity_id", "agent_id"]);
  assert.ok(optional.legacy_client_optional.includes(operation.operationId));
  assert.deepEqual(openapi.paths[path].put.requestBody.content["application/json"].example, { name: "Design review" });
});

test("Inbox pins are optional PUTs on the matching agent or task", async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(`fixtures/api/http/${path}`, root), "utf8"));
  const [manifest, optional] = await Promise.all([read("resource-manifest.json"), read("optional-operations.json")]);
  for (const [kind, path, key] of [
    ["conversation", "/v1/entities/{entity_id}/conversation-inbox-pin", "entity_id"],
    ["tasks", "/v1/tasks/{task_id}/inbox-pin", "task_id"],
  ]) {
    const op = manifest.operations.find(operation => operation.method === `${kind}.set_inbox_pin`);
    assert.equal(op?.verb, "PUT");
    assert.equal(op.path, path);
    assert.deepEqual(op.pathParams, [key]);
    assert.ok(optional.legacy_client_optional.includes(op.operationId));
  }
});

test("single-alert snooze uses optional PUT and DELETE resources", async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(`fixtures/api/http/${path}`, root), "utf8"));
  const [manifest, openapi, optional] = await Promise.all([
    read("resource-manifest.json"), read("openapi.json"), read("optional-operations.json"),
  ]);
  const path = "/v1/alerts/{alert_id}/snooze";
  for (const [method, verb] of [["snooze", "PUT"], ["unsnooze", "DELETE"]]) {
    const operation = manifest.operations.find(({ operationId }) => operationId === `alerts_${method}`);
    assert.equal(operation?.verb, verb);
    assert.equal(operation.path, path);
    assert.deepEqual(operation.pathParams, ["alert_id"]);
    assert.ok(optional.bridge_withheld.includes(operation.operationId));
  }
  assert.deepEqual(openapi.paths[path].put.requestBody.content["application/json"].example, { until: null });
});

test("the generator inventories ordinary, required-context and optional-context methods", () => {
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("scripts/http-resource-manifest.mjs", root)), "--check"], { encoding: "utf8" });
  assert.match(output, /235 explicit resource routes; generated artifacts current/);
});


test("creation attempts use explicit resources without staged exclusions", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  for (const method of ["environment.create", "environment.discard_unused", "environment.create_project", "project.discard_unused"]) {
    assert.ok(manifest.operations.some((operation) => operation.method === method), `Missing creation resource ${method}`);
    for (const exclusions of Object.values(stagedConsumerExclusions)) {
      assert.ok(!exclusions.some(({ use }) => use[0] === method));
    }
  }
});

test("staged environment edits have explicit resource routes", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  for (const method of ["project.rename", "environment.rename", "environment.add_source", "environment.remove_source", "environment.update_source", "environment.sync_source", "environment.set_isolation"]) {
    assert.ok(manifest.operations.some((operation) => operation.method === method), `Missing staged resource ${method}`);
  }
});


test("released settings deletion has explicit environment and project resources", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  for (const method of ["environment.delete", "project.delete", "project.delete_preview"]) {
    assert.equal(manifest.operations.filter(entry => entry.method === method).length, 1, method);
  }
  assert.equal(manifest.operations.length, 235);
});

test("task ask dismissal targets a comment and returns an immediate result", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  const route = manifest.operations.find(({ method }) => method === "tasks.dismiss_ask");
  assert.ok(route, "task ask dismissal has a mapped resource");
  assert.equal(route.operationId, "tasks_dismiss_ask");
  assert.equal(route.verb, "PUT");
  assert.equal(route.path, "/v1/tasks/{task_id}/comments/{comment_id}/dismissal");
  assert.deepEqual(route.pathParams, ["task_id", "comment_id"]);
  assert.equal(route.requires_events, false);
});

test("project stall settings use an explicit project-scoped resource", async () => {
  const manifest = JSON.parse(await readFile(new URL("fixtures/api/http/resource-manifest.json", root), "utf8"));
  const operation = manifest.operations.find(entry => entry.method === "project.set_task_stall_thresholds");
  assert.equal(operation?.verb, "PUT");
  assert.equal(operation?.path, "/v1/projects/{project_id}/task-stall-thresholds");
  assert.deepEqual(operation?.pathParams, ["project_id"]);
  assert.equal(operation?.requires_events, false);
});
