// Whether a conversation may be told what the page shows. The page's context
// is about one project on one device, so only a conversation of that same
// project on that same device hears it.

const placeOf = (place) => ({ deviceId: place?.deviceId ?? null, projectId: place?.projectId ?? null });

const samePlace = (conversation, standing) =>
  Boolean(conversation.deviceId && conversation.projectId)
  && conversation.deviceId === standing.deviceId
  && conversation.projectId === standing.projectId;

/** The share decision for one conversation over one page. `standing` is the
 * page's place, or null where the page is about no project. A conversation
 * that is the page's own (`onOwnPage`) shares whatever the route names. */
export function contextShareOf(conversation, standing, { onOwnPage = false } = {}) {
  const own = placeOf(conversation);
  if (onOwnPage) return { shared: true, conversation: own, standing: own };
  if (!standing) return { shared: false, conversation: own, standing: null };
  const page = placeOf(standing);
  return { shared: samePlace(own, page), conversation: own, standing: page };
}
