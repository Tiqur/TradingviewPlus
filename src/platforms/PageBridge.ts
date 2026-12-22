// Applies the chart appearance defaults sent by ChartDefaults (XM and TradingView),
// adds Auto Timeframe Colors' custom colours to the colour picker, and runs Auto Save
// Layout and Auto Magnet (XM).
//
// The chart's settings API lives in the page's own JavaScript, which content
// scripts can't call. In Chrome/Opera this file is injected into the page itself
// ("world": "MAIN" in the manifest). Firefox has no such option, so there it
// runs as a normal content script and reaches the page through wrappedJSObject.
document.addEventListener('tvp-apply-chart-defaults', async (e: Event) => {
  const page = (window as any).wrappedJSObject || window;
  // Charting library (XM) exposes its API as tradingViewApi (it also has an unrelated
  // TradingViewApi object); tradingview.com only has TradingViewApi
  const api = page.tradingViewApi || page.TradingViewApi;
  if (!api) return; // not a chart page

  const defaults = JSON.parse((e as CustomEvent).detail);
  const chart = api.activeChart();

  // A theme change resets chart colours to the theme's, so switch first
  const themes = api.themes?.();
  if (defaults.darkTheme && themes && themes.getCurrentThemeName() !== 'dark') await themes.setStdTheme('dark');

  // The library's window.applyOverrides is what XM's widget calls; TradingView only has the chart's
  const overrides = page.JSON.parse(JSON.stringify(defaults.overrides));
  if (typeof page.applyOverrides === 'function') page.applyOverrides(overrides);
  else chart.applyOverrides(overrides);

  if (defaults.magnet) api.magnetEnabled().setValue(true);

  // Volume is added once the chart's data has loaded, which on a fresh load comes after
  // this runs; dataReady calls back right away if it has already loaded
  if (defaults.removeVolume) {
    chart.dataReady(() => {
      for (const study of chart.getAllStudies()) if (study.name === 'Volume') chart.removeEntity(study.id);
    });
  }

  tvpAddCustomColors(page, defaults.customColors);

  // "Play sound for executions" is only read from settings when the chart loads,
  // so this takes effect from the next load.
  if (defaults.executionSound) {
    const settings = page.TVSettings;
    const trading = JSON.parse(settings.getValue('trading.chart.proterty') || '{}'); // sic: TradingView's key
    const sound = JSON.parse(trading.orderExecutedSoundParams || '{}');
    sound.enabled = 1;
    trading.orderExecutedSoundParams = JSON.stringify(sound);
    settings.setValue('trading.chart.proterty', JSON.stringify(trading));
  }

  // Then Ctrl + S (Cmd + S on a Mac), so the layout is saved as when you press it. dataReady
  // calls back in order, so this comes after the Volume removal.
  chart.dataReady(() => {
    const mac = /Mac/.test(navigator.platform);
    const key = { key: 's', code: 'KeyS', keyCode: 83, ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent('keydown', key));
    document.dispatchEvent(new KeyboardEvent('keyup', key));
  });
});

// Saves the chart's layout under its name, or as "Save" if it has none (which creates the
// layout), as Ctrl + S does but without asking for a name
function tvpSaveLayout(page: any, api: any) {
  // Firefox: functions the page calls back have to be exported to it
  const noop = typeof exportFunction === 'function' ? exportFunction(() => {}, page) : () => {};
  api.saveChartToServer(noop, noop, page.JSON.parse(JSON.stringify({ chartName: api.layoutName() || 'Save' })));
}

// Colour picker "custom colours": add missing ones in order, keep the user's.
// The picker re-reads this each time it opens and keeps at most 29.
function tvpAddCustomColors(page: any, colors: string[]) {
  const settings = page.TVSettings;
  const stored: string[] = JSON.parse(settings.getValue('pickerCustomColors') || '[]');
  const missing = colors.filter(c => !stored.some(s => s.toLowerCase() === c.toLowerCase()));
  if (missing.length) settings.setValue('pickerCustomColors', JSON.stringify(stored.concat(missing).slice(-29)));
}

// Auto Timeframe Colors: a custom colour can only be picked from the chart's colour menu
// while it is one of the picker's custom colours
document.addEventListener('tvp-add-custom-colors', (e: Event) => {
  const page = (window as any).wrappedJSObject || window;
  if (page.TVSettings) tvpAddCustomColors(page, JSON.parse((e as CustomEvent).detail));
});

// Auto Timeframe Colors' picker shows the picker's custom colours (the reply is sent while
// the request is still being dispatched) and removes them on right-click
document.addEventListener('tvp-get-custom-colors', () => {
  const page = (window as any).wrappedJSObject || window;
  const colors = page.TVSettings ? page.TVSettings.getValue('pickerCustomColors') || '[]' : '[]';
  document.dispatchEvent(new CustomEvent('tvp-custom-colors', { detail: String(colors) }));
});

document.addEventListener('tvp-remove-custom-color', (e: Event) => {
  const page = (window as any).wrappedJSObject || window;
  if (!page.TVSettings) return;
  const color = String((e as CustomEvent).detail).toLowerCase();
  const stored: string[] = JSON.parse(page.TVSettings.getValue('pickerCustomColors') || '[]');
  page.TVSettings.setValue('pickerCustomColors', JSON.stringify(stored.filter(c => c.toLowerCase() !== color)));
});

// Auto Save Layout (XM). XM's chart doesn't save its layout by itself, and opens a fresh,
// unnamed chart on every visit. When the page loads, the most recently saved layout is
// reopened; if there is none (or the feature is switched on later on an unnamed chart),
// the chart is saved as "Save". From then on the chart signals onAutoSaveNeeded a few
// seconds after each change to a named layout, as TradingView's own autosave does, and
// the layout is saved under its name.
// Switching accounts loads that account's last chart in place: under its layout's name, but
// as a new chart, so saving it would add a layout (or hit XM's layout limit). The account's
// saved layout is opened instead.
declare const exportFunction: ((fn: Function, target: object) => any) | undefined;
let autoSaveWanted = false;
let autoSaveStarted = false;
let autoSave: { api: any, onChange: any, onLoad: any } | null = null;

document.addEventListener('tvp-auto-save', (e: Event) => {
  const page = (window as any).wrappedJSObject || window;
  // Firefox: functions the page calls back have to be exported to it
  const toPage = (fn: Function) => typeof exportFunction === 'function' ? exportFunction(fn, page) : fn;
  const atPageLoad = !autoSaveStarted;
  autoSaveStarted = true;
  autoSaveWanted = JSON.parse((e as CustomEvent).detail);

  if (!autoSaveWanted && autoSave) {
    autoSave.api.unsubscribe('onAutoSaveNeeded', autoSave.onChange);
    autoSave.api.unsubscribe('chart_loaded', autoSave.onLoad);
    autoSave = null;
  }
  if (!autoSaveWanted || autoSave) return;

  // Wait until the chart has loaded its data. The chart is replaced while the page
  // starts, so the current one is checked each time rather than waiting on the first.
  const noop = toPage(() => {});
  const timer = setInterval(() => {
    const api = page.tradingViewApi;
    try { if (!api?.activeChart().dataReady(noop)) return; } catch { return; }
    clearInterval(timer);
    if (!autoSaveWanted || autoSave) return;

    const save = () => tvpSaveLayout(page, api);

    // Unless the chart is one of the account's saved layouts, opens the one with its name (the
    // latest if several have it, or the latest layout if none has), or saves the chart if the
    // account has no layouts yet. XM's list is empty until XM has loaded the account's layouts,
    // which can be a few seconds after the chart, so an empty list is asked for again every
    // second for 10 seconds before the chart is saved as a new layout.
    const openSaved = (retries = 10) => api.getSavedCharts(toPage((charts: any[]) => {
      const latestFirst = Array.from(charts).sort((a: any, b: any) => b.modified_iso - a.modified_iso);
      if (latestFirst.some((c: any) => String(c.id) === String(api.layoutId()))) return;
      const layout = latestFirst.find((c: any) => c.name === api.layoutName()) || latestFirst[0];
      if (layout) api.loadChartFromServer(layout);
      else if (retries > 0) setTimeout(() => { if (autoSaveWanted) openSaved(retries - 1); }, 1000);
      else save();
    }));

    if (atPageLoad) openSaved();
    else if (!api.layoutName()) save();

    autoSave = { api, onChange: toPage(save), onLoad: toPage(() => openSaved()) };
    api.subscribe('onAutoSaveNeeded', autoSave.onChange);
    api.subscribe('chart_loaded', autoSave.onLoad);
  }, 500);
});

// Auto Magnet (XM). XM's chart starts with the magnet off on every visit. Each time the
// feature is switched on (including at page load), the magnet is turned on once the chart
// has loaded; its weak / strong mode is left as it is. Turning the magnet off by hand
// lasts until the next load.
document.addEventListener('tvp-auto-magnet', (e: Event) => {
  if (!JSON.parse((e as CustomEvent).detail)) return;
  const page = (window as any).wrappedJSObject || window;
  const noop = typeof exportFunction === 'function' ? exportFunction(() => {}, page) : () => {};
  // As for Auto Save: the chart is replaced while the page starts, so check the current one
  const timer = setInterval(() => {
    const api = page.tradingViewApi;
    try { if (!api?.activeChart().dataReady(noop)) return; } catch { return; }
    clearInterval(timer);
    api.magnetEnabled().setValue(true);
  }, 500);
});

// Drawing Defaults (XM). A drawing tool's defaults are its last-used settings, saved each time
// they're changed, but XM's chart keeps only favourites between visits, so they're lost. Each
// time the feature is switched on (including at page load), TVP's styles are saved as the
// favourite tools' defaults once the chart has loaded; drawings already made keep theirs.
// Switching the feature off leaves them until the next load.
document.addEventListener('tvp-drawing-defaults', (e: Event) => {
  const page = (window as any).wrappedJSObject || window;
  const styles = page.JSON.parse((e as CustomEvent).detail);
  const noop = typeof exportFunction === 'function' ? exportFunction(() => {}, page) : () => {};
  // As for Auto Save: the chart is replaced while the page starts, so check the current one
  const timer = setInterval(() => {
    const api = page.tradingViewApi;
    try { if (!api?.activeChart().dataReady(noop)) return; } catch { return; }
    clearInterval(timer);
    for (const tool of Object.keys(styles)) page.TradingView.saveDefaults(tool, styles[tool]);
  }, 500);
});

// Position Tool Orders (XM). "Create limit order…" on a long or short position hands XM the tool's
// price, take profit, stop loss and quantity, but XM's order ticket takes only the price (and puts in
// the most lots the account can open). Right after that menu item is clicked, TVP waits for XM to put
// the price in its ticket, then puts in the tool's lot size as the lots and switches TP/SL on with the
// tool's take profit and stop loss. It only fills in the ticket: it never presses Buy, Sell or Place
// Order.
let positionToolOrdersWanted = false;
document.addEventListener('tvp-position-tool-orders', (e: Event) => {
  positionToolOrdersWanted = JSON.parse((e as CustomEvent).detail);
});

// Caught before the menu acts on the click, while the tool is still selected
document.addEventListener('click', (e: MouseEvent) => {
  if (!positionToolOrdersWanted) return;
  const item = (e.target as Element).closest?.('tr');
  if (!item || !/create limit order/i.test(item.textContent || '')) return;
  const order = tvpPositionOrder();
  if (order) tvpFillXmTicket(order);
}, true);

interface TvpPositionOrder { decimals: number, entry: number, takeProfit: number, stopLoss: number, lots: number }

// The selected long or short position as an order: its stop and target are distances from the entry
// in ticks, and the lots are the tool's "Lot size" as you typed it (not the quantity the tool works
// out from account size and risk), rounded down to XM's step of 0.01 lots
function tvpPositionOrder(): TvpPositionOrder | null {
  const page = (window as any).wrappedJSObject || window;
  const chart = page.tradingViewApi?.activeChart();
  if (!chart) return null;
  const selected = Array.from(chart.selection().allSources());
  const tools = Array.from(chart.getAllShapes()).filter((s: any) => selected.includes(s.id) && /^(long|short)_position$/.test(s.name));
  if (tools.length !== 1) return null;
  const tool: any = tools[0];
  const shape = chart.getShapeById(tool.id);
  const props = shape.getProperties();
  const entry = shape.getPoints()[0].price;
  const symbol = chart.symbolExt();
  const tick = symbol.minmov / symbol.pricescale;
  const sign = tool.name === 'long_position' ? 1 : -1;
  return {
    decimals: Math.round(Math.log10(symbol.pricescale)),
    entry,
    takeProfit: entry + sign * props.profitLevel * tick,
    stopLoss: entry - sign * props.stopLevel * tick,
    // A hair over, so that e.g. 0.29 × 100 (28.999…) still makes 29
    lots: Math.floor(props.lotSize * 100 + 1e-6) / 100,
  };
}

// Fills in XM's order ticket (in the page around the chart) once XM has put the order's price in it
async function tvpFillXmTicket(order: TvpPositionOrder) {
  const doc = window.parent.document;
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const numberIn = (input: HTMLInputElement) => parseFloat(input.value.replace(/[^\d.]/g, ''));
  // Looks for something every 100 ms for up to 3 seconds
  const waitFor = async <T>(find: () => T | null | undefined): Promise<T | null> => {
    for (let i = 0; i < 30; i++) {
      const found = find();
      if (found) return found;
      await sleep(100);
    }
    return null;
  };

  const form = await waitFor(() => Array.from(doc.querySelectorAll('app-order-form')).find(form => {
    const price = form.querySelector<HTMLInputElement>('app-pending-order input[type="text"]');
    return price && numberIn(price).toFixed(order.decimals) === order.entry.toFixed(order.decimals);
  }));
  if (!form) return;
  // XM puts in its own amount after the price
  await sleep(500);

  // Lots rather than Quantity (units)
  const lotsTab = Array.from(form.querySelectorAll<HTMLElement>('app-order-tabs button')).find(b => /^lots?$/i.test(b.textContent!.trim()));
  if (lotsTab && order.lots > 0) {
    if (!lotsTab.classList.contains('active')) { lotsTab.click(); await sleep(100); }
    const amount = form.querySelector<HTMLInputElement>('app-order-volume input[type="text"]');
    if (amount) tvpType(amount, order.lots.toFixed(2));
  }

  // TP/SL on, set by price rather than by amount; XM lists take profit first
  const tpsl = form.querySelector<HTMLInputElement>('app-order-tpsl xm-ion-toggle input[type="checkbox"]');
  if (!tpsl) return;
  if (!tpsl.checked) tpsl.click();
  const priceTab = await waitFor(() => form.querySelector<HTMLElement>('app-order-tpsl .tabs-container button'));
  if (!priceTab || !/price/i.test(priceTab.textContent!)) return;
  if (!priceTab.classList.contains('active')) { priceTab.click(); await sleep(100); }
  const levels = await waitFor(() => {
    const inputs = form.querySelectorAll<HTMLInputElement>('app-order-tpsl input[type="text"]');
    return inputs.length === 2 ? inputs : null;
  });
  if (!levels) return;
  tvpType(levels[0], order.takeProfit.toFixed(order.decimals));
  tvpType(levels[1], order.stopLoss.toFixed(order.decimals));
}

// Replaces an input's text as typing it would, so XM's input mask and form take it as typed
function tvpType(input: HTMLInputElement, text: string) {
  input.focus();
  input.select();
  input.ownerDocument.execCommand('insertText', false, text);
  input.blur();
}

// Faster Auto Save (TradingView). TradingView saves drawings apart from the layout, 500 ms after
// each change, but saves the layout itself (timeframe, symbol, indicators, chart settings) only
// 5 minutes after the first change, so reloading before then loses those. TVP saves the layout
// 15 seconds after the first unsaved change instead, and when Scroll Timeframes switches timeframe
// while there are unsaved changes. As with TradingView's own autosave, only a named layout with
// autosave on is saved.
//
// When TradingView's server answers a drawing save with 429 (too many saves), TradingView skips
// saving drawings for 5 minutes and doesn't try again when the pause ends, so drawings made
// meanwhile stay unsaved until the next change. Saving during the pause doesn't help (TradingView
// skips the drawings then too), so TVP saves the layout once the pause is over.
if (location.hostname.endsWith('tradingview.com')) {
  const page = (window as any).wrappedJSObject || window;
  const toPage = (fn: Function) => typeof exportFunction === 'function' ? exportFunction(fn, page) : fn;
  const pageFetch = page.fetch;
  const noop = toPage(() => {});
  let afterPause: ReturnType<typeof setTimeout> | undefined;
  let afterChange: ReturnType<typeof setTimeout> | undefined;
  let lastSave = 0;

  // Saves the layout as TradingView's autosave does (autoSave marks the save as one), while
  // Faster Auto Save is on (TradingViewPlatform sets the attribute)
  const save = () => {
    if (!document.documentElement.hasAttribute('data-tvp-faster-auto-save')) return;
    const api = page.TradingViewApi;
    const service = api?._saveChartService;
    if (!service?.autoSaveEnabled().value() || !service.layoutId()) return;
    lastSave = Date.now();
    api.saveChartToServer(noop, noop, page.JSON.parse('{"autoSave":true}'));
  };
  const hasChanges = () => !!page.TradingViewApi?._saveChartService?.hasChangesWV().value();

  // The layout has unsaved changes as long as TradingView shows "Save" under its name. Once
  // nothing is unsaved (it was saved), the next change starts the 15 seconds again.
  const startTimer = () => {
    if (!hasChanges()) { clearTimeout(afterChange); afterChange = undefined; return; }
    if (afterChange) return;
    afterChange = setTimeout(() => { afterChange = undefined; if (hasChanges()) save(); }, 15000);
  };
  if (location.pathname.startsWith('/chart')) {
    const waitForChart = setInterval(() => {
      const service = page.TradingViewApi?._saveChartService;
      if (!service) return;
      clearInterval(waitForChart);
      service.hasChangesWV().subscribe(toPage(startTimer));
      startTimer();
    }, 1000);
  }

  // Scroll Timeframes clicks the next timeframe right after this event, so the save comes after
  // the switch and includes it. At most once every 5 seconds while scrolling through
  // timeframes; the 15-second save covers the rest.
  document.addEventListener('tvp-timeframe-switch', () => {
    if (hasChanges() && Date.now() - lastSave >= 5000) setTimeout(save, 0);
  });

  const onDrawingsSaved = (response: any) => {
    if (response.status !== 429) return;
    clearTimeout(afterPause);
    // TradingView's pause is 5 minutes from its 429; a few seconds more to be past it
    afterPause = setTimeout(save, 305000);
  };

  page.fetch = toPage((input: any, init?: any) => {
    const result = pageFetch.call(page, input, init);
    // TradingView's drawings storage: a PUT with the layout in its address
    if (init?.method === 'PUT' && String(input).includes('layout_id=')) result.then(toPage(onDrawingsSaved), toPage(() => {}));
    return result;
  });
}

// Minimal Fullscreen on XM: Shift + F on the chart opens XM's own fullscreen (as its ⛶ button
// does) rather than TradingView's. This file runs before TradingView's scripts, so this listener
// comes first. Only real key presses are taken; the extension's own Shift + F (below) gets through.
window.addEventListener('keydown', (e: KeyboardEvent) => {
  if (!e.isTrusted || e.code !== 'KeyF' || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
  if (!document.documentElement.hasAttribute('data-tvp-xm-fullscreen-key')) return;
  if ((e.target as Element).closest?.('input, textarea, [contenteditable="true"]')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  document.dispatchEvent(new CustomEvent('tvp-xm-fullscreen-key'));
}, true);

// Minimal Fullscreen on XM: switches the chart to TradingView's own fullscreen layout (as
// Shift + F does) without the browser going fullscreen, so XM's page and trade panel stay.
// TradingView asks for browser fullscreen while handling the key, so that request is
// answered with a no-op for the moment the key is handled.
document.addEventListener('tvp-toggle-chart-fullscreen', () => {
  const page = (window as any).wrappedJSObject || window;
  const root = page.document.documentElement;
  const noFullscreen = () => Promise.resolve();
  root.requestFullscreen = typeof exportFunction === 'function' ? exportFunction(noFullscreen, page) : noFullscreen;
  const key = { key: 'F', code: 'KeyF', keyCode: 70, shiftKey: true, bubbles: true, cancelable: true };
  document.dispatchEvent(new KeyboardEvent('keydown', key));
  document.dispatchEvent(new KeyboardEvent('keyup', key));
  delete root.requestFullscreen;
});
