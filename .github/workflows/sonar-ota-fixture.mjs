import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const [operation, recordsFile, seedFile] = process.argv.slice(2);
const webOrigin = 'http://127.0.0.1:18765';
if (operation === 'server') {
  createServer((request, response) => {
    if (request.url === '/first' && existsSync(seedFile)) {
      response.setHeader('Set-Cookie', 'sonar_fixture=keep; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax');
    }
    if (['/first', '/second'].includes(request.url)) {
      appendFileSync(recordsFile, JSON.stringify({
        page: request.url,
        signedIn: /\bsonar_fixture=keep\b/.test(request.headers.cookie ?? ''),
      }) + '\n');
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<title>Sonar fixture ' + request.url + '</title><main>Sonar profile test</main>');
  }).listen(18765, '127.0.0.1');
} else {
  async function waitFor(callback, description, timeout = 50000) {
    const deadline = Date.now() + timeout;
    let lastError;
    do {
      try {
        const result = await callback();
        if (result) return result;
      } catch (error) { lastError = error; }
      await delay(400);
    } while (Date.now() < deadline);
    throw new Error('Timed out: ' + description, { cause: lastError });
  }

  const endpoint = await waitFor(async () => {
    const response = await fetch('http://127.0.0.1:19222/json/list', { signal: AbortSignal.timeout(2000) });
    return (await response.json()).find(page => page.url.startsWith('file://') && page.type === 'page')?.webSocketDebuggerUrl;
  }, 'desktop renderer on the local test port');
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let id = 0;
  socket.addEventListener('message', event => {
    const { id, result, error } = JSON.parse(event.data);
    pending.get(id)?.(error ?? result);
    pending.delete(id);
  });
  function evaluate(expression) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('Renderer evaluation timed out'));
      }, 15000);
      pending.set(requestId, result => {
        clearTimeout(timer);
        if (result?.exceptionDetails) reject(new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text));
        else if (result?.message) reject(new Error(result.message));
        else resolve(result?.result?.value);
      });
      socket.send(JSON.stringify({
        id: requestId, method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true },
      }));
    });
  }

  try {
    if (operation === 'seed') {
      await waitFor(() => evaluate(`(() => {
        const button = Array.from(document.querySelectorAll('button,[role=button]'))
          .find(element => /^(Continue without an account|Hesapsız devam et)$/i.test(element.textContent.trim()));
        if (!button) return false;
        window.localStorage.setItem('personal:seed:v1', 'complete');
        button.click();
        return true;
      })()`), 'Clicking the local profile button');
      await waitFor(() => evaluate(`!!window.ferdium?.stores.user.isLoggedIn && window.ferdium.stores.services.allServicesRequest.wasExecuted && Array.isArray(window.ferdium.stores.services.allServicesRequest.result)`), 'local workspace');
      await evaluate(`window.ferdium.stores.services._createService({
        recipeId: 'franz-custom-website',
        serviceData: {name: 'Sonar OTA fixture', customUrl: '${webOrigin}/first'}
      }).then(() => true)`);
      const serviceId = await waitFor(() => evaluate(`window.ferdium.stores.services.all.find(service => service.name === 'Sonar OTA fixture')?.id`), 'custom test service');
      await delay(1000);
      await evaluate(`(() => {
        window.ferdium.actions.settings.update({type: 'app', data: {universalDarkMode: false}});
        window.ferdium.actions.service.openTab({serviceId: ${JSON.stringify(serviceId)}, url: '${webOrigin}/second'});
        return true;
      })()`);
    } else {
      const state = await waitFor(() => evaluate(`(() => {
        const service = window.ferdium?.stores.services?.all?.find(item => item.name === 'Sonar OTA fixture');
        return service?.id ? {id: service.id, appTheme: window.ferdium.stores.settings.app.universalDarkMode} : null;
      })()`), 'the existing service after upgrade');
      assert.equal(state.appTheme, false);
      if (operation === 'design') {
        const tabs = await waitFor(() => evaluate(`(() => {
          const strip = document.querySelector('.services__webview-wrapper.is-active .service-tab-strip');
          if (!strip) return null;
          const active = strip.querySelector('[role=tab][aria-selected=true]');
          const newTab = strip.querySelector('button[aria-label="Yeni sekme aç"]');
          const search = strip.querySelector('button[aria-label="Sekmelerde ara"]');
          if (!(active && newTab && search)) return null;
          return { count: strip.querySelectorAll('[role=tab]').length,
            stripHeight: strip.getBoundingClientRect().height,
            radius: getComputedStyle(active.parentElement).borderRadius,
            actionWidth: newTab.getBoundingClientRect().width };
        })()`), 'Windows tab strip rendered');
        assert.deepEqual(tabs, { count: 2, stripHeight: 32, radius: '9px', actionWidth: 28 });
        await evaluate(`(() => {
          document.querySelector('.services__webview-wrapper.is-active button[aria-label="Sekmelerde ara"]').click();
          return true;
        })()`);
        await waitFor(() => evaluate(`document.activeElement?.getAttribute('aria-label') === 'Sekme ara'`), 'tab search focus');
        console.log('Windows displayed the rounded 32px tab strip and focused tab search.');
      }

    }
    console.log(operation === 'seed' ? 'Created a local account, custom app, two tabs and a changed preference.' : 'Loaded the existing local account, custom app and changed preference after upgrade.');
  } finally {
    socket.close();
  }
}
