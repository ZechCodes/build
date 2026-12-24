let current;

export function bindVoiceSelectionSharing(sharing) {
  current = sharing;
  return () => { if (current === sharing) current = null; };
}

export const canShareVoiceSelection = () => current?.available() === true;
export const shareVoiceSelection = () => current?.share();
