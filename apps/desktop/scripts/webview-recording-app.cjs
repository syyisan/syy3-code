// Electron entry for webview-recording.test.mjs: records preview guests as the app does and
// writes the background color of each page, on screen and as recorded, to result.json.
const NodeFS = require("node:fs");
const NodeHttp = require("node:http");
const NodePath = require("node:path");
const { app, BrowserWindow, nativeImage } = require("electron");

const [webPreferences, pagesJson, profile] = process.argv.slice(-3);
const pages = JSON.parse(pagesJson);
app.setPath("userData", profile);

const server = NodeHttp.createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(pages[request.url.slice(1)] ?? "<!doctype html><title>host</title>");
});

const pixelOf = (image) => {
  const { width } = image.getSize();
  const bitmap = image.toBitmap();
  const offset = (200 * width + 300) * 4;
  return [bitmap[offset + 2], bitmap[offset + 1], bitmap[offset]];
};

// Records the tab to a video file's bytes, then plays that video and returns a frame of it.
const recordTab = async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
  const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp9" });
  const chunks = [];
  const stopped = new Promise((resolve) => (recorder.onstop = resolve));
  const recorded = new Promise((resolve) => {
    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      chunks.push(event.data);
      resolve();
    };
  });
  recorder.start(200);
  await recorded;
  recorder.stop();
  await stopped;
  for (const track of stream.getTracks()) track.stop();
  const video = document.createElement("video");
  video.muted = true;
  video.src = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType }));
  const presented = new Promise((resolve) => video.requestVideoFrameCallback(resolve));
  await video.play();
  await presented;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0);
  return canvas.toDataURL("image/png");
};

const measure = async (name, port) => {
  const window = new BrowserWindow({
    width: 480,
    height: 360,
    webPreferences: { webviewTag: true },
  });
  const attached = new Promise((resolve) =>
    window.webContents.once("did-attach-webview", (_event, guest) => resolve(guest)),
  );
  await window.loadURL(`http://127.0.0.1:${port}/host`);
  await window.webContents.executeJavaScript(`{
    const view = document.createElement("webview");
    view.setAttribute("webpreferences", ${JSON.stringify(webPreferences)});
    view.style.cssText = "position:absolute;inset:0;width:400px;height:300px;background:white";
    view.src = "about:blank";
    document.body.append(view);
    0;
  }`);
  const guest = await attached;
  // The app also sets an opaque base through the debugger, but a cross-site frame added later or a
  // detach takes it away at no fixed moment, so the guest is measured without it.
  await guest.loadURL(`http://127.0.0.1:${port}/${name}`);
  guest.debugger.attach("1.3");
  const screencast = await new Promise((resolve) => {
    guest.debugger.on("message", (_event, method, params) => {
      if (method === "Page.screencastFrame") resolve(params.data);
    });
    // What a server-side recording of this tab reads. It also waits for the guest's first frame,
    // before which Chromium refuses to capture it.
    void guest.debugger.sendCommand("Page.startScreencast", { format: "jpeg", quality: 90 });
  });
  window.webContents.session.setDisplayMediaRequestHandler((_request, callback) =>
    callback({ video: guest.mainFrame }),
  );
  const recording = nativeImage.createFromDataURL(
    await window.webContents.executeJavaScript(`(${recordTab})()`, true),
  );
  const colors = {
    screen: pixelOf(await window.webContents.capturePage()),
    recording: pixelOf(recording),
    screencast: pixelOf(nativeImage.createFromBuffer(Buffer.from(screencast, "base64"))),
  };
  window.destroy();
  return colors;
};

app.on("window-all-closed", () => {});
void app.whenReady().then(async () => {
  try {
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    const results = {};
    for (const name of Object.keys(pages)) results[name] = await measure(name, port);
    NodeFS.writeFileSync(NodePath.join(profile, "result.json"), JSON.stringify(results));
    app.exit(0);
  } catch (error) {
    console.error(error?.name, error?.message, error?.stack);
    app.exit(1);
  }
});
