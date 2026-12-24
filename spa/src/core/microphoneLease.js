let current = null;

export function acquireMicrophone(owner) {
  if (current) return { busy: current.owner };
  const lease = {
    owner,
    release() {
      if (current === lease) current = null;
    },
  };
  current = lease;
  return lease;
}
