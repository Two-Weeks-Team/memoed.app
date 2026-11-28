import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';

const [base, mode, output] = process.argv.slice(2);
assert.ok(['hard','idle'].includes(mode));
const url = new URL('/demo/', base).href;
const browser = await chromium.launch({ channel:'chrome', headless:true });
const evidence = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  const a = await browser.newPage();
  const b = await browser.newPage({ viewport:{width:390,height:844}, colorScheme:'dark' });
  await Promise.all([a.goto(url), b.goto(url)]);
  const claim = async () => {
    const [response] = await Promise.all([
      a.waitForResponse((res)=>res.url().endsWith('/api/demo/claim') && res.ok()),
      a.getByRole('button',{name:'Start demo',exact:true}).click(),
    ]);
    const lease = await response.json();
    await a.locator('#workspace').getByRole('heading',{name:'Coastal journeys',exact:true}).waitFor();
    await b.getByText(/Current session ends in up to \d\d:\d\d/).waitFor();
    assert.equal(lease.hardEndsAt - lease.startedAt, 600_000);
    return lease;
  };
  async function waitForWarning(startedAt) {
    await a.locator('#idle-warning').filter({hasText:/Ending in 00:(?:10|09)/}).waitFor({timeout:65_000});
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 59_500 && elapsed < 62_500, `idle warning after ${elapsed}ms`);
    return elapsed;
  }

  const first = await claim();
  if (mode === 'hard') {
    let activities = 0;
    while (Date.now() + 35_000 < first.hardEndsAt) {
      await sleep(35_000);
      const [activity] = await Promise.all([
        a.waitForResponse((res)=>res.url().endsWith('/api/demo/activity') && res.ok()),
        a.getByRole('button',{name:'Dawn at Carmel',exact:true}).click(),
      ]);
      const renewed = await activity.json();
      assert.ok(renewed.accepted);
      assert.equal(renewed.hardEndsAt, first.hardEndsAt);
      activities++;
    }
    await a.locator('#entry').waitFor({timeout:40_000});
    const elapsed = Date.now() - first.startedAt;
    assert.ok(elapsed >= 599_500 && elapsed < 602_500, `hard deadline after ${elapsed}ms`);
    await b.getByText('Available',{exact:true}).waitFor({timeout:5_000});
    evidence.push({case:'hard deadline during trusted browser activity',elapsedMs:elapsed,activities});
  } else {
    const firstWarning = await waitForWarning(first.startedAt);
    const [activity] = await Promise.all([
      a.waitForResponse((res)=>res.url().endsWith('/api/demo/activity') && res.ok()),
      a.getByRole('button',{name:'Dawn at Carmel',exact:true}).click(),
    ]);
    const renewed = await activity.json();
    assert.equal(renewed.hardEndsAt,first.hardEndsAt);
    await a.locator('#idle-warning').waitFor({state:'hidden',timeout:3_000});
    await waitForWarning(renewed.idleWarnAt-60_000);
    await a.locator('#entry').waitFor({timeout:15_000});
    const idleElapsed = Date.now() - (renewed.idleWarnAt-60_000);
    assert.ok(idleElapsed >= 69_500 && idleElapsed < 72_500, `idle termination after ${idleElapsed}ms`);
    await b.getByText('Available',{exact:true}).waitFor({timeout:5_000});
    evidence.push({case:'idle, trusted interaction cancels warning, idle expires',firstWarningMs:firstWarning,
      idleElapsedMs:idleElapsed,hardDeadlineUnchanged:true});
    const disconnected = await claim();
    await a.close();
    await b.getByText('Available',{exact:true}).waitFor({timeout:75_000});
    const disconnectedElapsed = Date.now()-disconnected.startedAt;
    assert.ok(disconnectedElapsed>=69_500 && disconnectedElapsed<74_000);
    evidence.push({case:'server expiry after tab closes',elapsedMs:disconnectedElapsed});
  }
  if (output) writeFileSync(output,JSON.stringify({base,mode,evidence},null,2)+'\n');
  console.log(JSON.stringify({mode,evidence},null,2));
} finally {
  await browser.close();
}
