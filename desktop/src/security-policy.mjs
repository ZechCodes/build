export const APP_URL = "https://getbuild.ing/app/desktop";

const { origin: APP_ORIGIN, pathname: APP_PATH } = new URL(APP_URL);
const APP_ALIASES = new Set(["/app", "/app/"]);
const SIGN_IN_URL = `${APP_ORIGIN}/auth/login?next=/app/&view=signin`;
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function parseUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function classifyNavigation(value) {
  const url = parseUrl(value);
  if (!url) return "deny";
  if (url.origin === APP_ORIGIN && url.pathname === APP_PATH) return "internal";
  if (url.origin === APP_ORIGIN && APP_ALIASES.has(url.pathname)) return "app-alias";
  if (url.origin === APP_ORIGIN && url.pathname === "/auth/logout") return "sign-out";
  if (url.href === SIGN_IN_URL) return "sign-in";
  if (EXTERNAL_PROTOCOLS.has(url.protocol)) return "external";
  return "deny";
}

export function installNavigationPolicy(webContents, { openExternal, loadInternal, signOut, signIn }) {
  const handleNavigation = (event, url, _isInPlace, isMainFrame = true) => {
    const destination = classifyNavigation(url);
    if (destination === "internal") return;

    event.preventDefault();
    if (!isMainFrame) return;
    if (destination === "app-alias") loadInternal(APP_URL);
    if (destination === "sign-out") void signOut();
    if (destination === "sign-in") void signIn();
    if (destination === "external") openExternal(url);
  };

  webContents.on("will-navigate", handleNavigation);
  webContents.on("will-redirect", handleNavigation);
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  webContents.setWindowOpenHandler(({ url }) => {
    const destination = classifyNavigation(url);
    if (destination === "internal") loadInternal(url);
    if (destination === "app-alias") loadInternal(APP_URL);
    if (destination === "sign-out") void signOut();
    if (destination === "sign-in") void signIn();
    if (destination === "external") openExternal(url);
    return { action: "deny" };
  });
}

// Recovery recognizes documents that may reject a desktop credential. It does
// not grant navigation, permissions or Bearer headers to any additional URL.
export function isAuthenticationDocument(value) {
  const url = parseUrl(value);
  if (url?.origin !== APP_ORIGIN) return false;
  return url.pathname === APP_PATH || APP_ALIASES.has(url.pathname) || url.pathname.startsWith("/auth/");
}

export function installUnauthorizedResponsePolicy(webRequest, getWebContents, recover) {
  webRequest.onHeadersReceived({ urls: [`${APP_ORIGIN}/*`] }, (details, callback) => {
    const contents = getWebContents();
    const unauthorized = details.statusCode === 401 && details.resourceType === "mainFrame"
      && contents && details.webContentsId === contents.id && isAuthenticationDocument(details.url);
    callback(unauthorized ? { cancel: true } : {});
    if (unauthorized) recover(details.id, details.url);
  });
}

const isAppOrigin = (value) => parseUrl(value)?.origin === APP_ORIGIN;

// Electron names the media in a request's list and in a check's single field.
function isMicrophoneOnly({ mediaType, mediaTypes = [mediaType] }) {
  return mediaTypes.length > 0 && mediaTypes.every((media) => media === "audio");
}

/** Grants notifications to the application origin, and the microphone only to
 * the application page in the main frame of the main window. */
export function installPermissionPolicy(session, getMainContents) {
  const isMainPage = (contents, { isMainFrame, requestingUrl }) =>
    Boolean(contents) && contents === getMainContents() && isMainFrame === true &&
    classifyNavigation(requestingUrl) === "internal";
  const permitted = {
    notifications: (_contents, origin) => isAppOrigin(origin),
    media: (contents, _origin, details) => isMainPage(contents, details) && isMicrophoneOnly(details),
  };
  const allowed = (contents, permission, origin, details) =>
    Object.hasOwn(permitted, permission) && permitted[permission](contents, origin, details);

  session.setPermissionCheckHandler(allowed);
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowed(contents, permission, details.requestingUrl, details)));
}

function isAuthenticatedRequest(value, resourceType) {
  const url = parseUrl(value);
  if (url?.origin !== APP_ORIGIN) return false;
  if (url.pathname === APP_PATH) return resourceType === "mainFrame";
  // API fetches need credentials, but navigating to an API URL does not.
  return resourceType === "xhr" && url.pathname.startsWith("/api/");
}

export function authorizeRequestHeaders(url, headers, accessToken, resourceType) {
  // The all-URL hook strips supplied or inherited credentials before applying
  // the app's request allowlist, including after cross-origin redirects.
  const cleanHeaders = Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"),
  );
  if (!accessToken || !isAuthenticatedRequest(url, resourceType)) return cleanHeaders;
  return { ...cleanHeaders, Authorization: `Bearer ${accessToken}` };
}

export function installAuthorizationHeader(webRequest, getAccessToken) {
  webRequest.onBeforeSendHeaders(
    { urls: ["<all_urls>"] },
    (details, callback) => {
      callback({
        requestHeaders: authorizeRequestHeaders(
          details.url,
          details.requestHeaders,
          getAccessToken(),
          details.resourceType,
        ),
      });
    },
  );
}

export function createWindowOptions({ development, platform = process.platform, preload }) {
  return {
    width: 1280,
    height: 800,
    minWidth: 600,
    minHeight: 500,
    backgroundColor: "#131313",
    show: false,
    ...(platform === "darwin" ? {
      titleBarStyle: "hidden",
      titleBarOverlay: { height: 44 },
    } : {}),
    webPreferences: {
      ...(preload ? {preload} : {}),
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
      contextIsolation: true,
      devTools: development,
      navigateOnDragDrop: false,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  };
}
