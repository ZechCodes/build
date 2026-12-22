/** Runs in the page: a tone from its own audio graph stands in for the
 *  microphone, so nobody is recorded. */
export const useToneForMicrophone = () => {
  const getUserMedia = async () => {
    const context = new AudioContext();
    const tone = context.createOscillator();
    const out = context.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    return out.stream;
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, addEventListener() {}, removeEventListener() {} } });
};
