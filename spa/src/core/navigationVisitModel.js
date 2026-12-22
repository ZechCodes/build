export const destinationIdentity = (row) => `${row.kind}:${row.key}`;
export const byVisitTime = (left, right) => right.at - left.at || destinationIdentity(left).localeCompare(destinationIdentity(right));
