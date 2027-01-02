/* oxlint-disable unicorn/consistent-function-scoping -- One block adds no other names to the page. */
// What a page can read about its browser. Runs in the page's own world and
// resolves to one JSON value. It sends nothing and reads no address.
{
  const attempt = async (read) => {
    try {
      return await read();
    } catch (error) {
      return `error: ${error.name}`;
    }
  };
  const limit = (promise, ms = 3000) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms, "timeout"))]);
  const isNative = (value) =>
    /\{\s*\[native code\]\s*\}$/u.test(Function.prototype.toString.call(value));

  // The width of a text tells whether a family exists, compared with two fallbacks.
  const families = [
    ["Windows", ["Segoe UI", "Calibri", "Consolas", "Yu Gothic", "Meiryo"]],
    ["macOS", ["Helvetica Neue", "Menlo", "Hiragino Sans"]],
    ["web", ["Arial", "Times New Roman", "Courier New", "Verdana", "Georgia", "Comic Sans MS"]],
    ["Linux", ["DejaVu Sans", "Liberation Sans", "Ubuntu", "Cantarell", "Noto Sans"]],
    ["Noto CJK", ["Noto Sans CJK JP", "Noto Serif CJK JP"]],
  ];
  const context = document.createElement("canvas").getContext("2d");
  const width = (font) => {
    context.font = `72px ${font}`;
    return context.measureText("mmmmmmmmmmlliWQ@永あ").width;
  };
  const hasFont = (name) =>
    ["monospace", "serif"].some((base) => width(`"${name}", ${base}`) !== width(base));
  const hasColorEmoji = () => {
    const canvas = document.createElement("canvas");
    const draw = canvas.getContext("2d");
    draw.font = '32px "Noto Color Emoji", "Apple Color Emoji", "Segoe UI Emoji"';
    draw.fillText("😀", 0, 40);
    const { data } = draw.getImageData(0, 0, 64, 64);
    return data.some(
      (value, at) => at % 4 === 0 && (value !== data[at + 1] || value !== data[at + 2]),
    );
  };

  const graphics = (kind) => {
    const gl = document.createElement("canvas").getContext(kind);
    if (!gl) return null;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    return (
      info && [
        gl.getParameter(info.UNMASKED_VENDOR_WEBGL),
        gl.getParameter(info.UNMASKED_RENDERER_WEBGL),
      ]
    );
  };

  // V8 reads the name of a logged error once to print it, and again to describe
  // it to each client that enabled the Runtime domain.
  const nameReads = () => {
    let reads = 0;
    const error = new Error("probe");
    Object.setPrototypeOf(
      error,
      new Proxy(Error.prototype, {
        get(target, key, receiver) {
          if (key === "name") reads += 1;
          return Reflect.get(target, key, receiver);
        },
      }),
    );
    console.debug(error);
    return reads;
  };

  const probe = async () => {
    const asked = ["notifications", "geolocation", "camera", "microphone", "clipboard-read"];
    const states = asked.map(async (name) => [
      name,
      await attempt(async () => (await navigator.permissions.query({ name })).state),
    ]);
    const permissions = Object.fromEntries(await Promise.all(states));
    const devices = await attempt(() => limit(navigator.mediaDevices.enumerateDevices()));
    const voices = await attempt(async () => {
      if (!speechSynthesis.getVoices().length)
        await limit(
          new Promise((resolve) => speechSynthesis.addEventListener("voiceschanged", resolve)),
          1500,
        );
      return speechSynthesis.getVoices().length;
    });
    const hints = await attempt(() =>
      navigator.userAgentData.getHighEntropyValues([
        "architecture",
        "bitness",
        "formFactors",
        "fullVersionList",
        "model",
        "platformVersion",
      ]),
    );
    const format = Intl.DateTimeFormat().resolvedOptions();
    return {
      automation: {
        webdriver: navigator.webdriver,
        nameReads: nameReads(),
        globals: Object.getOwnPropertyNames(window).filter((name) =>
          /cdc_|playwright|puppeteer|selenium|webdriver|pateat|browse(?!r)|opencode/iu.test(name),
        ),
        credentialsNative: [
          isNative(navigator.credentials.get),
          isNative(navigator.credentials.create),
        ],
      },
      identity: {
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        hints,
        chrome: Object.keys(window.chrome ?? {}).toSorted(),
        plugins: navigator.plugins.length,
        pdfViewer: navigator.pdfViewerEnabled,
      },
      locale: {
        languages: navigator.languages,
        intl: format.locale,
        timeZone: format.timeZone,
        date: new Date(0).toLocaleString(),
      },
      machine: {
        cores: navigator.hardwareConcurrency,
        memory: navigator.deviceMemory,
        touch: navigator.maxTouchPoints,
        webgl: graphics("webgl"),
        webgl2: graphics("webgl2"),
        webgpu: await attempt(async () => {
          const adapter = await limit(navigator.gpu.requestAdapter());
          return adapter && [adapter.info.vendor, adapter.info.architecture];
        }),
        devices: Array.isArray(devices) ? devices.map(({ kind }) => kind) : devices,
        voices,
        h264: document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"'),
      },
      window: {
        screen: [
          screen.width,
          screen.height,
          screen.availWidth,
          screen.availHeight,
          screen.colorDepth,
        ],
        outer: [outerWidth, outerHeight, screenX, screenY],
        inner: [innerWidth, innerHeight],
        ratio: devicePixelRatio,
        visibility: document.visibilityState,
        focus: document.hasFocus(),
      },
      permissions: { notification: globalThis.Notification?.permission, ...permissions },
      fonts: {
        ...Object.fromEntries(families.map(([system, names]) => [system, names.filter(hasFont)])),
        colorEmoji: hasColorEmoji(),
      },
    };
  };
  globalThis.probe = probe;
}
