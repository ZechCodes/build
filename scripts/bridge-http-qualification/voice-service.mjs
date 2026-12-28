// What a person does in the open voice settings to turn voice on, for the
// scripts that drive the page with Playwright.

/** Chooses the device's first available voice service, turns voice on and answers the service's name in the list. */
export async function turnOnVoice(page, deviceId, timeout = 15_000) {
  await page.selectOption("#voice-agent-device", deviceId, { timeout });
  const service = page.locator('#voice-agent-model option:not([value=""]):enabled').first();
  await service.waitFor({ state: "attached", timeout }).catch(async (error) => {
    const listed = await page.locator("#voice-agent-model option").allTextContents();
    throw new Error(`The device has no available voice service. The list shows: ${listed.join(", ") || "nothing"}.`, { cause: error });
  });
  const name = await service.textContent();
  await page.selectOption("#voice-agent-model", await service.getAttribute("value"));
  await page.check("#voice-agent-enabled", { timeout });
  return name;
}
