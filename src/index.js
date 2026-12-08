// index.js — Worker entry. Validates schedule.json, tab-items.json and
// shop-items.json at module load so a bad file fails the deploy, not a
// check-in.

import scheduleJson from '../schedule.json';
import tabItemsJson from '../tab-items.json';
import shopItemsJson from '../shop-items.json';
import { validateSchedule } from './schedule.js';
import { validateTabItems, validateShopItems } from './tab.js';
import { createApp, defaultDeps } from './app.js';
import { jobsForCron, isTabStartTick } from './cron.js';
import { tabConfig } from './tab.js';

const schedule = validateSchedule(scheduleJson);
const tabItems = validateTabItems(tabItemsJson);
const shopItems = validateShopItems(shopItemsJson);
const deps = defaultDeps();
const app = createApp(schedule, deps, { tabItems, shopItems });

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },

  async scheduled(event, env, ctx) {
    const now = new Date(event.scheduledTime);
    const tz = env.TZ || schedule.timezone;
    const tab = tabConfig(env, tabItems);
    for (const job of jobsForCron(event.cron, now, tz, { tabOn: tab.enabled, tabAutoHour: tab.autoHour })) {
      if (job === 'roster') {
        const result = await deps.runRosterSync(env, schedule, now);
        console.log(`roster sync: ${result.outcome}`, JSON.stringify(result));
      } else if (job === 'rollup' || job === 'rollup_more') {
        const result = await deps.runRollup(env, schedule, now, { resume: job === 'rollup_more' });
        if (result.did !== false) console.log(`rollup push: ${result.outcome}`, JSON.stringify(result));
      } else if (job === 'tab') {
        const result = await deps.runTab(env, tab, now, { start: isTabStartTick(now, tz, tab.autoHour) });
        if (result.did) console.log(`tab close-out: ${result.outcome}`, JSON.stringify(result));
      }
    }
  },
};
