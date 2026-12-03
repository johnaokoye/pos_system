import { test, expect } from './fixtures.js';

// Home's scenes (public/js/home-season.js): Settings → Home Screen Scene
// (road and vehicles, or the store) for ordinary days, and Home Screen
// Holiday Scene: "christmas" shows the store dressed for Christmas, with the
// store name on its sign; "off" leaves the everyday scene; "auto" follows the
// store-clock date (1 Dec – 6 Jan).
test('the scene follows the Home Screen Scene and Holiday Scene settings', async ({ page }) => {
  const before = await page.evaluate(() => App.api('GET', '/settings'));
  const show = async (mode, scene = 'road') => page.evaluate(async ([m, sc]) => {
    await App.api('PUT', '/settings', { home_season_theme: m, home_scene: sc, store_name: 'Total Tools Rental and Electrical Supplies LTD' });
    await App.loadSettings();
    App.showSection('home');
  }, [mode, scene]);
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

    // Everyday scene "Our store": the store, undecorated, no vehicles.
    await show('off', 'store');
    await expect(page.locator('.home-land.store-scene .hol-scene text')).toHaveText('TOTAL TOOLS');
    await expect(page.locator('.home-land.holiday')).toHaveCount(0);
    await expect(page.locator('.home-land .hol-bulb, .home-land .hol-star')).toHaveCount(0);
    await expect(page.locator('.home-veh')).toHaveCount(0);
    await expect(page.locator('#home-greet')).not.toContainText(/greetings|Christmas|New Year/);
    // The holiday scene still takes over in season.
    await show('christmas', 'store');
    await expect(page.locator('.home-land.store-scene.holiday .hol-star')).toHaveCount(1);

    // auto: on in December, off in July.
    expect(await page.evaluate(() => { const real = App._homeSeasonDay; App.settings.home_season_theme = 'auto';
      App._homeSeasonDay = () => '12-10'; const dec = App._homeSeason();
      App._homeSeasonDay = () => '07-10'; const jul = App._homeSeason();
      App._homeSeasonDay = () => '01-06'; const jan = App._homeSeason();
      App._homeSeasonDay = real; return [dec, jul, jan]; })).toEqual(['christmas', null, 'christmas']);
  } finally {
    await page.evaluate(v => App.api('PUT', '/settings', { home_season_theme: v.season || 'auto', home_scene: v.scene || 'road', store_name: v.name || '' }), { season: before.home_season_theme, scene: before.home_scene, name: before.store_name });
  }
});
