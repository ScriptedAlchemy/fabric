import { chromium } from "playwright";

export async function launchChromium() {
  try {
    return await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  } catch (error) {
    if (error.message.includes("Executable doesn't exist at")) return undefined;
    throw error;
  }
}
