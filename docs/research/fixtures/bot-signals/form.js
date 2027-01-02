/* oxlint-disable no-await-in-loop -- One step at a time, as a person would. */
// The script of one `execute` in Lustret. It fills in a public test form with
// synthetic values, in four ways, and returns what the page's check says.
const rounds = ["today", "paced keys", "paced pointer", "both"];
const values = [
  ["#email", "synthetic.test@example.com"],
  ["#password", "Synthetic!90"],
];
const button = "#loginForm button";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (low, high) => low + Math.random() * (high - low);
let at = { x: 900, y: 700 };

// Move in 18 steps on a curve to a point off the center, then click there.
async function approach(selector) {
  const box = await page.locator(selector).boundingBox();
  const from = at;
  at = {
    x: Math.round(box.x + box.width * between(0.25, 0.7)),
    y: Math.round(box.y + box.height * between(0.3, 0.7)),
  };
  for (let step = 1; step <= 18; step += 1) {
    const t = step / 18;
    const way = t ** 3 * (10 - 15 * t + 6 * t * t);
    await page.mouse.move(
      Math.round(from.x + (at.x - from.x) * way),
      Math.round(from.y + (at.y - from.y) * way + Math.sin(Math.PI * way) * 40),
    );
    await sleep(between(4, 12));
  }
  await page.mouse.click(at.x, at.y);
}

const results = [];
for (const round of rounds) {
  const pointer = round === "paced pointer" || round === "both";
  const keys = round === "paced keys" || round === "both";
  await page.goto("https://deviceandbrowserinfo.com/are_you_a_bot_interactions");
  await sleep(1200);
  const begun = Date.now();
  for (const [selector, value] of values) {
    if (pointer) await approach(selector);
    else if (keys) await page.click(selector);
    if (keys) await page.keyboard.type(value, { delay: 95 });
    else await page.fill(selector, value);
  }
  await (pointer ? approach(button) : page.click(button));
  const ms = Date.now() - begun;
  await sleep(2500);
  const found = await page.evaluate(() => document.body.innerText.match(/"\w+"\s*:\s*true/gu));
  results.push({ round, ms, found });
}
return results;
