import { test, expect } from './fixtures.js';

// Home's seasonal scene (public/js/home-season.js): Settings → Home Screen
// Holiday Scene. "christmas" shows the store dressed for Christmas, with the
// store name on its sign, in place of the road and vehicles; "off" brings
// the vehicles back; "auto" follows the store-clock date (1 Dec – 6 Jan).
test('the holiday scene follows the Home Screen Holiday Scene setting', async ({ page }) => {
  const before = await page.evaluate(() => App.api('GET', '/settings'));
  const show = async mode => page.evaluate(async m => {
    await App.api('PUT', '/settings', { home_season_theme: m, store_name: 'Total Tools Rental and Electrical Supplies LTD' });
    await App.loadSettings();
    App.showSection('home');
  }, mode);
  try {
    await show('christmas');
    await expect(page.locator('.home-land.holiday .hol-scene')).toHaveCount(2); // the scene + the parked cars in front of the walkers
    await expect(page.locator('.home-land .hol-scene text')).toHaveText('TOTAL TOOLS');
    await expect(page.locator('.home-veh')).toHaveCount(0);
    // Near-row walkers (lower on the pavement) are drawn over far-row ones, the parked cars over both.
    const layers = await page.evaluate(() => [...document.querySelectorAll('.hol-walker')].map(w => [parseFloat(w.style.bottom), Number(getComputedStyle(w).zIndex)]));
    const carsZ = await page.evaluate(() => Number(getComputedStyle(document.querySelector('.hol-cars')).zIndex));
    for (const [b1, z1] of layers) for (const [b2, z2] of layers) if (b1 < b2) expect(z1).toBeGreaterThan(z2);
    expect(Math.min(...layers.map(([, z]) => carsZ - z))).toBeGreaterThan(0);
    await expect(page.locator('#home-greet')).toContainText(/greetings|Christmas|New Year/);

    await show('off');
    await expect(page.locator('.home-land.holiday')).toHaveCount(0);
    await expect(page.locator('.home-veh')).toHaveCount(5);

    // auto: on in December, off in July.
    expect(await page.evaluate(() => { const real = App._homeSeasonDay; App.settings.home_season_theme = 'auto';
      App._homeSeasonDay = () => '12-10'; const dec = App._homeSeason();
      App._homeSeasonDay = () => '07-10'; const jul = App._homeSeason();
      App._homeSeasonDay = () => '01-06'; const jan = App._homeSeason();
      App._homeSeasonDay = real; return [dec, jul, jan]; })).toEqual(['christmas', null, 'christmas']);
  } finally {
    await page.evaluate(v => App.api('PUT', '/settings', { home_season_theme: v.season || 'auto', store_name: v.name || '' }), { season: before.home_season_theme, name: before.store_name });
  }
});
