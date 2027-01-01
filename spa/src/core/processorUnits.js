export const celsiusText = (celsius) => `${Math.round(celsius * 10) / 10} °C`;

export const clockSpeedText = (mhz) =>
  mhz < 1000 ? `${Math.round(mhz)} MHz` : `${Math.round(mhz / 10) / 100} GHz`;
