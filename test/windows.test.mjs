// The agents' and the phone's windows stay off the screen, and a Dock click always brings the user's own window forward
// (src/windows.mjs), with stand-ins for Chrome and the Mac.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { startWindows } from "../src/windows.mjs";

const APP = "com.flowplus.app";
const wait = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function mac() {
  const open = [];
  const did = { hides: 0, opens: 0, listeners: [] };
  // left -1460, top 995 is where Chrome puts a 1500 wide window that was asked to go to -12000, 5000.
  function window(name, { hidden = false, left = hidden ? -1460 : 22, top = hidden ? 995 : 87, width = 1500, focus = false } = {}) {
    const p = { name, hidden, left, top, width, focus, moved: 0, shown: 0 };
    p.url = () => `https://flow.google.com/u/1/project/${name}`;
    p.isClosed = () => !open.includes(p);
    p.evaluate = async () => p.focus;
    p.bringToFront = async () => {
      p.shown++;
      p.focus = true;
    };
    p.context = () => ({
      newCDPSession: async () => ({
        send: async (method, { bounds } = {}) => {
          if (method === "Browser.getWindowForTarget") return { windowId: 1, bounds: { left: p.left, top: p.top, width: p.width, height: 950 } };
          assert.equal(method, "Browser.setWindowBounds");
          assert.deepEqual(bounds, { left: -12000, top: 5000 }, "only its place changes");
          p.moved++;
          p.left = 40 - p.width;
          p.top = 995;
        },
        detach: async () => {},
      }),
    });
    open.push(p);
    return p;
  }
  const windows = startWindows({
    appId: APP,
    pages: () => [...open],
    isHidden: async (p) => p.hidden,
    open: () => did.opens++,
    hide: () => did.hides++,
    listen: () => {
      const l = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), killed: false, kill: () => (l.killed = true) });
      did.listeners.push(l);
      return l;
    },
    looks: [0, 5, 5],
  });
  const front = (...ids) => did.listeners.at(-1).stdout.emit("data", ids.map((id) => `Notification: kLSNotifyBecameFrontmost dataRef={ "CFBundleIdentifier"="${id}", "LSASN"=ASN:0x0-0x1: }\n`).join(""));
  const close = async (p) => {
    open.splice(open.indexOf(p), 1);
    await windows.settle();
  };
  return { did, window, windows, front, close };
}

test("with only his own windows, nothing is watched or moved", async () => {
  const m = mac();
  const his = m.window("his");
  await m.windows.settle();
  assert.deepEqual([m.did.listeners.length, m.did.hides, his.moved], [0, 0, 0]);
});

test("a Dock click puts the agents' window back off the screen and gives him his own", async () => {
  const m = mac();
  const his = m.window("his");
  const agents = m.window("agents", { hidden: true });
  await m.windows.settle();
  assert.equal(agents.moved, 0, "already off the screen: left alone");
  agents.left = 0; // the Mac pulled it onto the screen
  m.front(APP);
  await wait();
  assert.equal(agents.left, -1460);
  assert.equal(his.shown, 1, "his window gets the keyboard, once");
  assert.equal(m.did.opens, 0);
  // He clicks his own window, which already has the keyboard: nothing moves.
  m.front("com.apple.finder");
  m.front(APP);
  await wait();
  assert.deepEqual([his.shown, agents.moved], [1, 1]);
});

test("the phone's tall window, which Chrome opens at the top of the screen, goes down to the corner", async () => {
  const m = mac();
  m.window("his");
  const phone = m.window("phone", { hidden: true, width: 500, left: -460, top: 30 }); // as measured on 2026-12-21
  await m.windows.settle();
  assert.deepEqual([phone.moved, phone.left, phone.top], [1, -460, 995]);
  await m.windows.settle();
  assert.equal(phone.moved, 1, "and stays there");
});

test("his window closed: Flow Plus steps back, and the next Dock click opens one window", async () => {
  const m = mac();
  const his = m.window("his", { focus: true });
  m.window("agents", { hidden: true });
  await m.windows.settle();
  assert.equal(m.did.hides, 0);
  await m.close(his);
  await m.windows.settle();
  assert.equal(m.did.hides, 1, "once");
  m.front(APP);
  m.front(APP);
  await wait();
  await m.windows.settle(); // the agents' page loads while his window is still on its way
  assert.deepEqual([m.did.opens, m.did.hides], [1, 1]);
  // It opened, he closes it again, and wants it back a moment later.
  const again = m.window("again", { focus: true });
  await m.windows.settle();
  await m.close(again);
  assert.equal(m.did.hides, 2);
  m.front(APP);
  await wait();
  assert.equal(m.did.opens, 2);
});

test("a window that comes up while Flow Plus looks is never hidden", async () => {
  const m = mac();
  m.window("agents", { hidden: true });
  const looking = m.windows.settle();
  m.window("his");
  await looking;
  assert.equal(m.did.hides, 0);
});

test("he is already in another app: Flow Plus does not jump in front of it", async () => {
  const m = mac();
  const his = m.window("his");
  m.window("agents", { hidden: true });
  await m.windows.settle();
  m.front(APP, "com.apple.finder"); // both in one report
  await wait();
  m.front(APP);
  m.front("com.apple.finder");
  await wait();
  assert.equal(his.shown, 0);
});

test("the watch ends with the last hidden window, and starts again with the next", async () => {
  const m = mac();
  m.window("his");
  const agents = m.window("agents", { hidden: true });
  await m.windows.settle();
  await m.close(agents);
  assert.equal(m.did.listeners[0].killed, true);
  m.window("phone", { hidden: true, width: 480, left: -440 });
  await m.windows.settle();
  assert.equal(m.did.listeners.length, 2);
  m.windows.stop();
  assert.equal(m.did.listeners[1].killed, true);
});
