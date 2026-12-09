import { test, expect } from '@playwright/test';

test.describe('EdgeCast Watch & Studio E2E (live LL-HLS + WS chat + cost telemetry)', () => {
  test('Studio login, live video playback, 2-tab realtime chat, viewer count, and cost transparency', async ({
    browser,
  }) => {
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      // 1. Login on /studio as seeded demo user
      await pageA.goto('/studio');
      await pageA.getByTestId('auth-email').fill('demo@edgecast.local');
      await pageA.getByTestId('auth-password').fill('demo1234!');
      await pageA.getByTestId('auth-submit').click();

      // Studio dashboard loads: channel title input, stream keys, uPlot chart, sessions table
      await expect(pageA.getByTestId('channel-title-input')).toBeVisible();
      await expect(pageA.getByTestId('uplot-chart').locator('canvas')).toBeVisible();
      await expect(pageA.getByTestId('sessions-table')).toBeVisible();

      // Wait briefly for live telemetry sample on Studio then screenshot
      await expect(pageA.getByTestId('telemetry-ingest')).not.toHaveText('0 kbps', {
        timeout: 20_000,
      });

      // 2. Navigate Tab A (authenticated) to /c/demo and open Tab B (guest) on /c/demo
      await pageA.goto('/c/demo');
      await pageB.goto('/c/demo');

      await expect(pageA.getByTestId('ws-connection-state')).toHaveText(/connected/);
      await expect(pageB.getByTestId('ws-connection-state')).toHaveText(/connected/);

      // Guest tab sees read-only prompt
      await expect(pageB.getByTestId('guest-chat-prompt')).toBeVisible();

      // 3. Verify LL-HLS video actually plays (`currentTime` advances on real video frames)
      const videoA = pageA.getByTestId('live-video');
      await expect(videoA).toBeVisible();

      await pageA.waitForFunction(
        () => {
          const v = document.querySelector<HTMLVideoElement>('[data-testid="live-video"]');
          return Boolean(v && v.readyState >= 2 && v.currentTime > 0);
        },
        undefined,
        { timeout: 25_000 },
      );

      const t1 = await videoA.evaluate((v: HTMLVideoElement) => v.currentTime);
      await pageA.waitForTimeout(2500);
      const t2 = await videoA.evaluate((v: HTMLVideoElement) => v.currentTime);
      expect(t2).toBeGreaterThan(t1);

      // 4. Verify viewer count coalesces to >= 2 across both tabs
      await expect
        .poll(
          async () => {
            const raw = await pageB.getByTestId('chat-viewer-count').textContent();
            return parseInt(raw?.replace(/\D+/g, '') ?? '0', 10);
          },
          { timeout: 10_000 },
        )
        .toBeGreaterThanOrEqual(2);

      // 5. Tab A sends chat -> Tab B receives it in real time
      const uniqueMsg = `Hello from Playwright ${Date.now()}`;
      await pageA.getByTestId('chat-input').fill(uniqueMsg);
      await pageA.getByTestId('chat-send-btn').click();

      await expect(pageA.getByTestId('chat-messages')).toContainText(uniqueMsg);
      await expect(pageB.getByTestId('chat-messages')).toContainText(uniqueMsg);

      // 6. Verify Cost Transparency panel reports real > 0 telemetry & estimated costs
      await expect
        .poll(
          async () => {
            const text = await pageA.getByTestId('live-cost-cdn').textContent();
            const val = parseFloat((text ?? '').replace(/[^0-9.]/g, ''));
            return Number.isFinite(val) ? val : 0;
          },
          { timeout: 15_000 },
        )
        .toBeGreaterThan(0);

      const selfCostText = await pageA.getByTestId('live-cost-selfhost').textContent();
      const selfCost = parseFloat((selfCostText ?? '').replace(/[^0-9.]/g, ''));
      expect(selfCost).toBeGreaterThan(0);

      // Verify projection slider updates projected CDN cost dynamically
      const beforeProj = await pageA.getByTestId('projected-cdn-cost').textContent();
      await pageA.getByTestId('projection-slider').fill('5000');
      await expect(pageA.getByTestId('projection-viewers-label')).toContainText('5,000');
      const afterProj = await pageA.getByTestId('projected-cdn-cost').textContent();
      expect(afterProj).not.toBe(beforeProj);

      // Save screenshots if requested by runner
      if (process.env.E2E_SCREENSHOT_DIR) {
        await pageA.evaluate(() => window.scrollTo(0, 0));
        await pageA.waitForTimeout(300);
        await pageA.screenshot({
          path: `${process.env.E2E_SCREENSHOT_DIR}/watch-demo.png`,
          fullPage: true,
        });
        await pageA.goto('/studio');
        await expect(pageA.getByTestId('uplot-chart').locator('canvas')).toBeVisible();
        await pageA.waitForTimeout(2500);
        await pageA.evaluate(() => window.scrollTo(0, 0));
        await pageA.waitForTimeout(200);
        await pageA.screenshot({
          path: `${process.env.E2E_SCREENSHOT_DIR}/studio-dashboard.png`,
          fullPage: true,
        });
      }
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
