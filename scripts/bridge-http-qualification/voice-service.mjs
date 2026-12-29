// What a person does in the open voice settings to turn voice on, for the
// scripts that drive the page with Playwright.

/** Chooses a voice service and turns voice on, then returns its name in the picker. */
export async function turnOnVoice(page, deviceId, timeout = 15_000, nameFilter) {
  await page.selectOption("#voice-agent-device", deviceId, { timeout });
  const available = page.locator('#voice-agent-model option:not([value=""]):enabled');
  const service = (nameFilter ? available.filter({ hasText: nameFilter }) : available).first();
  await service.waitFor({ state: "attached", timeout }).catch(async (error) => {
    const listed = await page.locator("#voice-agent-model option").allTextContents();
    throw new Error(`The device has no available voice service. The list shows: ${listed.join(", ") || "nothing"}.`, { cause: error });
  });
  const name = await service.textContent();
  await page.selectOption("#voice-agent-model", await service.getAttribute("value"));
  await page.check("#voice-agent-enabled", { timeout });
  return name;
}
