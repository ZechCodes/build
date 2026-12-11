export async function openTaskInfo(page, host = "") {
  await page.locator(`${host} button[data-task-more]`.trim()).click();
  await page.locator(`${host} [data-task-more-menu] .splitmenu [data-action="info"]`.trim()).click();
  const dialog = page.locator("#task-info-scrim [role=dialog]");
  await dialog.waitFor({ state: "visible", timeout: 5_000 });
  return dialog;
}

export async function closeTaskInfo(page) {
  await page.keyboard.press("Escape");
  await page.locator("#task-info-scrim").waitFor({ state: "detached", timeout: 5_000 });
}
