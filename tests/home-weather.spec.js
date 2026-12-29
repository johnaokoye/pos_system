import { test, expect } from './fixtures.js';

// Home when the weather service (Open-Meteo) is overloaded: sunrise/sunset
// still show (worked out in the browser), the forecast cards say it's
// unavailable instead of "—", and a forecast kept from earlier is shown with
// its time. The service is stubbed here; nothing goes to the internet.
const OVERLOADED = { status: 200, contentType: 'application/json', body: JSON.stringify({ reason: 'The service is overloaded', error: true }) };

function forecast() {
  const day = i => new Date(Date.now() + i * 864e5).toISOString().slice(0, 10);
  const n4 = v => [v, v, v, v];
  const hours = Array.from({ length: 24 }, (_, i) => new Date(Date.now() + i * 3600e3).toISOString().slice(0, 16));
  const h = v => hours.map(() => v);
  return {
    current: { temperature_2m: 29, apparent_temperature: 32, relative_humidity_2m: 70, weather_code: 1, wind_speed_10m: 12, is_day: 1, cloud_cover: 20, precipitation: 0 },
    daily: { time: [0, 1, 2, 3].map(day), weather_code: n4(1), temperature_2m_max: n4(31), temperature_2m_min: n4(23), sunrise: [0, 1, 2, 3].map(i => `${day(i)}T06:20`), sunset: [0, 1, 2, 3].map(i => `${day(i)}T17:30`), precipitation_probability_max: n4(10), precipitation_sum: n4(0), cloud_cover_mean: n4(20) },
    hourly: { time: hours, temperature_2m: h(29), weather_code: h(1), precipitation_probability: h(0), is_day: h(1), precipitation: h(0), cloud_cover: h(20) },
  };
}

async function openHome(page) {
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith('homeWx:') || k.startsWith('homeGeo2:')) localStorage.removeItem(k);
    App._homeWeather = null;
    App.currentUser.branches = (App.currentUser.branches || []).map(b => ({ ...b, city: 'Testville', state: '' }));
    App.currentUser.weather_branch = { name: 'Testville', city: 'Testville' };
    App.showSection('home');
  });
}

test.beforeEach(async ({ page }) => {
  await page.route('https://geocoding-api.open-meteo.com/**', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ results: [{ name: 'Testville', latitude: 18.0, longitude: -76.8, country_code: 'JM', admin1: 'Saint Andrew' }] }) }));
});

test('when the forecast service is overloaded, the sun times still show and the cards say why', async ({ page }) => {
  let calls = 0;
  await page.route('https://api.open-meteo.com/**', route => { calls++; return route.fulfill(OVERLOADED); });
  await openHome(page);
  await expect(page.locator('#home-weather')).toContainText('busy', { timeout: 15000 });
  expect(calls).toBeGreaterThanOrEqual(3); // tried three times before giving up for now (Home from sign-in may add its own)
  await expect(page.locator('#home-sun')).toContainText('↑');
  await expect(page.locator('#home-sun')).toContainText('of daylight');
  await expect(page.locator('#home-forecast')).toContainText('Forecast unavailable');
});

test('a forecast from earlier is shown with its time while the service is busy', async ({ page }) => {
  let busy = false;
  await page.route('https://api.open-meteo.com/**', route => busy ? route.fulfill(OVERLOADED) : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(forecast()) }));
  await openHome(page);
  await expect(page.locator('#home-weather .home-temp')).toContainText('29');
  await expect(page.locator('#home-weather')).not.toContainText('As of');

  busy = true;
  await page.evaluate(() => { App._homeWeather = null; App.showSection('home'); });
  await expect(page.locator('#home-weather')).toContainText('As of', { timeout: 15000 });
  await expect(page.locator('#home-weather .home-temp')).toContainText('29');
  await expect(page.locator('#home-forecast .home-day')).toHaveCount(3);
});

// Each opening of Home loads its own forecast. A slow one from an earlier
// opening (sign-in, or before switching °C/°F) must not paint over the latest.
test('a slow forecast from an earlier opening of Home does not replace the latest', async ({ page }) => {
  let release, held = 0;
  const late = new Promise(r => { release = r; });
  await page.route('https://api.open-meteo.com/**', async route => {
    if (new URL(route.request().url()).searchParams.get('temperature_unit') === 'celsius') { held++; await late; return route.fulfill(OVERLOADED); }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(forecast()) });
  });
  await page.evaluate(() => localStorage.setItem('homeTempUnit', 'C'));
  await openHome(page);
  await expect.poll(() => held).toBeGreaterThan(0);
  await page.evaluate(() => { localStorage.setItem('homeTempUnit', 'F'); App._homeWeather = null; App.showSection('home'); });
  await expect(page.locator('#home-weather .home-temp')).toContainText('°F');
  release();
  await page.waitForTimeout(7000); // the slow load tries three times over 5.5 s
  await expect(page.locator('#home-weather .home-temp')).toContainText('°F');
  await expect(page.locator('#home-weather')).not.toContainText('busy');
});
