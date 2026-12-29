// gbc1 Web プレビュー用の最小プレイヤー。
// binjgb（third_party/binjgb、MIT ライセンス）を使って game.gbc を動かす。
//
// 構成：
//   Joypad         … 8ボタンの押下状態。入力元（キーボード、タッチUI）ごとの押下をまとめ、
//                    エミュレータが毎フレーム読む。
//   KeyboardInput  … キーボードのキーを Joypad のボタンへ対応付ける。
//   TouchInput     … 画面上のボタン（タッチUI）を Joypad のボタンへ対応付ける。
//   Screen         … エミュレータの画面バッファを canvas へ描く。
//   Sound          … エミュレータの音声バッファを Web Audio で鳴らす。
//   Emulator       … binjgb の生成、実行ループ、上の部品の橋渡し。
"use strict";

const ROM_PATH = "game.gbc";

// binjgb の時間単位（ticks）は 4,194,304 Hz のクロック数。
const CPU_TICKS_PER_SECOND = 4194304;
// タブが裏に回った後などに一度に進めすぎないための上限（5フレーム分）。
const MAX_UPDATE_SEC = 5 / 60;

// binjgb の emulator_run_until が返すイベントのビット。
const EVENT_NEW_FRAME = 1;
const EVENT_AUDIO_BUFFER_FULL = 2;
const EVENT_UNTIL_TICKS = 4;

const AUDIO_FRAMES = 4096;
const AUDIO_LATENCY_SEC = 0.1;
const AUDIO_VOLUME = 0.5;
// 0: 補正なし、1: SameBoy の "Emulate Hardware"、2: Gambatte 相当
const CGB_COLOR_CURVE = 2;

// ゲームボーイのボタン。値は binjgb の set_joyp_* 関数名の末尾。
const Button = Object.freeze({
  UP: "up",
  DOWN: "down",
  LEFT: "left",
  RIGHT: "right",
  A: "A",
  B: "B",
  START: "start",
  SELECT: "select",
});

// 入力元（キーボード、タッチUI）ごとに押しているボタンの集合を持ち、
// どれか1つの入力元でも押していれば、そのボタンは押されている扱いにする。
class Joypad {
  constructor() {
    this.pressedBySource = new Map();
  }

  // 入力元が、自分がいま押しているボタンの集合をまるごと渡す。
  setPressed(source, buttons) {
    const known = new Set(Object.values(Button));
    for (const button of buttons) {
      if (!known.has(button)) {
        throw new Error(`Unknown button: ${button}`);
      }
    }
    this.pressedBySource.set(source, new Set(buttons));
  }

  isPressed(button) {
    for (const buttons of this.pressedBySource.values()) {
      if (buttons.has(button)) {
        return true;
      }
    }
    return false;
  }
}

// プレビュー用のキー割り当て（ゲームの仕様ではない）。
const KEY_TO_BUTTON = new Map([
  ["ArrowUp", Button.UP],
  ["ArrowDown", Button.DOWN],
  ["ArrowLeft", Button.LEFT],
  ["ArrowRight", Button.RIGHT],
  ["KeyX", Button.A],
  ["KeyZ", Button.B],
  ["Enter", Button.START],
  ["ShiftLeft", Button.SELECT],
  ["ShiftRight", Button.SELECT],
]);

// 押しているキーの集合を持ち、変わるたびに対応するボタンの集合を Joypad へ渡す。
// 左右の Shift のように、複数のキーが同じボタンに対応していても正しく扱える。
class KeyboardInput {
  constructor(joypad) {
    this.joypad = joypad;
    this.pressedKeys = new Set();
    window.addEventListener("keydown", (event) => this.onKey(event, true));
    window.addEventListener("keyup", (event) => this.onKey(event, false));
    // ウィンドウから離れたときに押しっぱなしにならないようにする。
    window.addEventListener("blur", () => {
      this.pressedKeys.clear();
      this.apply();
    });
  }

  onKey(event, isPressed) {
    if (!KEY_TO_BUTTON.has(event.code)) {
      return;
    }
    event.preventDefault();
    if (isPressed) {
      this.pressedKeys.add(event.code);
    } else {
      this.pressedKeys.delete(event.code);
    }
    this.apply();
  }

  apply() {
    const buttons = [...this.pressedKeys].map((code) => KEY_TO_BUTTON.get(code));
    this.joypad.setPressed(this, buttons);
  }
}

// 十字キーの中心付近（半径に対する割合）は、どの向きも押さない。
const DPAD_DEAD_ZONE = 0.25;

// 指が触り始めた部品の種類。
const TouchOrigin = Object.freeze({
  NONE: "none",
  DPAD: "dpad",
  BUTTON: "button",
});

// タッチUI。表示はタッチできる端末だけ（index.html の CSS で切り替える）。
// 指ごとに、触り始めた部品と押しているボタンを覚え、全部の指の分をまとめて Joypad へ反映する。
// 指を滑らせたときに意図しないボタンを押さないよう、どのボタンも、触り始めた指でだけ押せる。
// - 十字キーは、触り始めた向き（斜めなら2つ）だけを押せる。今の位置でもその向きを指している間だけ押し、
//   ほかの向きへ滑らせても、滑らせた先の向きは押さない。触り始めた向きから一度外れたら、
//   指を離すまでその向きは押さない（戻っても押さない）。中心付近で触り始めた指は何も押さない。
// - ボタンは、その上で触り始めた指でだけ押せる。ほかの場所から滑らせて入っても押さない。
//   触り始めたボタンの外へ一度出たら、指を離すまで押さない（戻っても押さない）。
class TouchInput {
  constructor(joypad, root) {
    this.joypad = joypad;
    this.dpad = root.querySelector("[data-dpad]");
    this.buttons = Array.from(root.querySelectorAll("[data-button]"));
    // 指（pointerId）ごとの記録。
    //   origin: 触り始めた部品の種類（TouchOrigin）
    //   directions: 十字キーで触り始めたときに指していた向きのうち、まだ一度も外れていない向きの集合
    //   button: 触り始めたボタンの要素
    //   pressed: 今押しているボタンの集合
    this.touchByPointer = new Map();

    root.addEventListener("pointerdown", (event) => {
      // 指がタッチUIの外へ出ても、離したことを確実に受け取れるようにする。
      root.setPointerCapture(event.pointerId);
      this.touchByPointer.set(event.pointerId, this.touchStartedAt(event.clientX, event.clientY));
      this.track(event);
    });
    root.addEventListener("pointermove", (event) => {
      if (this.touchByPointer.has(event.pointerId)) {
        this.track(event);
      }
    });
    for (const type of ["pointerup", "pointercancel"]) {
      root.addEventListener(type, (event) => {
        this.touchByPointer.delete(event.pointerId);
        this.apply();
      });
    }
    root.addEventListener("contextmenu", (event) => event.preventDefault());
  }

  // 位置 (x, y) で触り始めた指の記録（押しているボタンは track で決める）。
  touchStartedAt(x, y) {
    const rect = this.dpad.getBoundingClientRect();
    if (contains(rect, x, y)) {
      const directions = dpadDirectionsAt(rect, x, y);
      return { origin: TouchOrigin.DPAD, directions, button: null, pressed: new Set() };
    }
    const button = this.buttons.find((element) => contains(element.getBoundingClientRect(), x, y));
    if (button !== undefined) {
      return { origin: TouchOrigin.BUTTON, directions: new Set(), button, pressed: new Set() };
    }
    return { origin: TouchOrigin.NONE, directions: new Set(), button: null, pressed: new Set() };
  }

  // 指の今の位置から、その指が押しているボタンを決め直す。
  track(event) {
    event.preventDefault();
    const touch = this.touchByPointer.get(event.pointerId);
    const x = event.clientX;
    const y = event.clientY;
    switch (touch.origin) {
      case TouchOrigin.DPAD: {
        // 触り始めた向きのうち、今の位置でも指している向きだけを残して押す。外れた向きは、指を離すまで戻さない。
        const current = dpadDirectionsAt(this.dpad.getBoundingClientRect(), x, y);
        touch.directions = new Set([...touch.directions].filter((direction) => current.has(direction)));
        touch.pressed = touch.directions;
        break;
      }
      case TouchOrigin.BUTTON:
        if (contains(touch.button.getBoundingClientRect(), x, y)) {
          touch.pressed = new Set([touch.button.dataset.button]);
        } else {
          // 外へ出た指は、指を離すまで何も押さない指として扱う。
          touch.origin = TouchOrigin.NONE;
          touch.button = null;
          touch.pressed = new Set();
        }
        break;
      default:
        touch.pressed = new Set();
        break;
    }
    this.apply();
  }

  apply() {
    const pressed = [];
    for (const touch of this.touchByPointer.values()) {
      pressed.push(...touch.pressed);
    }
    this.joypad.setPressed(this, pressed);
  }
}

// 十字キーの領域 rect の中の位置 (x, y) で押している向きの集合。
// 領域の外と中心付近は、どの向きも押さない。
function dpadDirectionsAt(rect, x, y) {
  const found = new Set();
  if (!contains(rect, x, y)) {
    return found;
  }
  const dx = x - (rect.left + rect.width / 2);
  const dy = y - (rect.top + rect.height / 2);
  if (Math.hypot(dx, dy) >= (rect.width / 2) * DPAD_DEAD_ZONE) {
    // 右を0度、下向きを正とする角度で8方向に分ける。斜めは2つの向きを同時に押す。
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    if (Math.abs(angle) < 67.5) found.add(Button.RIGHT);
    if (Math.abs(angle) > 112.5) found.add(Button.LEFT);
    if (angle > 22.5 && angle < 157.5) found.add(Button.DOWN);
    if (angle < -22.5 && angle > -157.5) found.add(Button.UP);
  }
  return found;
}

function contains(rect, x, y) {
  return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

// タッチUIのうち、押されているボタン（十字キーは向きの印）を押された見た目にする。
function highlightPressedButtons(joypad, root) {
  const marks = Array.from(root.querySelectorAll("[data-button], [data-shows]"));
  const update = () => {
    requestAnimationFrame(update);
    for (const element of marks) {
      const button = element.dataset.button ?? element.dataset.shows;
      element.classList.toggle("pressed", joypad.isPressed(button));
    }
  };
  update();
}

// ブラウザの既定のタッチ操作を止める。
// iOS Safari は CSS の touch-action のうち auto と manipulation にしか対応していないため、JS で止める。
// - ページ全体で touchmove の既定動作（スクロール、ピンチでの拡大）を止める。
// - 操作する部分（タッチUIとゲーム画面）では touchstart の既定動作（連打での拡大）も止める。
//   ページ全体では止めない（止めるとリンクを押せなくなるため）。
// タッチUIは Pointer Events で動くので、これらを止めても入力には影響しない。
function suppressBrowserGestures(elements) {
  document.addEventListener("touchmove", (event) => event.preventDefault(), { passive: false });
  for (const element of elements) {
    element.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false });
  }
  // ピンチでの拡大（Safari 独自の gesture イベント）とダブルクリックでの拡大を止める。
  for (const type of ["gesturestart", "gesturechange", "dblclick"]) {
    document.addEventListener(type, (event) => event.preventDefault(), { passive: false });
  }
}

function wasmBytes(module, ptr, size) {
  return new Uint8Array(module.HEAP8.buffer, ptr, size);
}

class Screen {
  constructor(module, emulatorHandle, canvas) {
    this.context = canvas.getContext("2d");
    this.image = this.context.createImageData(canvas.width, canvas.height);
    // binjgb の画面バッファは RGBA 各8ビット、160×144。
    this.frameBuffer = wasmBytes(
      module,
      module._get_frame_buffer_ptr(emulatorHandle),
      module._get_frame_buffer_size(emulatorHandle),
    );
  }

  copyFrame() {
    this.image.data.set(this.frameBuffer);
  }

  draw() {
    this.context.putImageData(this.image, 0, 0);
  }
}

class Sound {
  constructor(module, emulatorHandle, audioContext) {
    this.audioContext = audioContext;
    // binjgb の音声バッファは左右交互の 8 ビット符号なし。
    this.buffer = wasmBytes(
      module,
      module._get_audio_buffer_ptr(emulatorHandle),
      module._get_audio_buffer_capacity(emulatorHandle),
    );
    this.nextStartSec = 0;
  }

  pushBuffer() {
    // ブラウザは利用者の操作があるまで音を鳴らさない（suspended のまま）。
    if (this.audioContext.state !== "running") {
      return;
    }
    const nowSec = this.audioContext.currentTime;
    if (this.nextStartSec < nowSec) {
      this.nextStartSec = nowSec + AUDIO_LATENCY_SEC;
    }
    const buffer = this.audioContext.createBuffer(
      2,
      AUDIO_FRAMES,
      this.audioContext.sampleRate,
    );
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let i = 0; i < AUDIO_FRAMES; i++) {
      left[i] = (this.buffer[2 * i] * AUDIO_VOLUME) / 255;
      right[i] = (this.buffer[2 * i + 1] * AUDIO_VOLUME) / 255;
    }
    const source = this.audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(this.audioContext.destination);
    source.start(this.nextStartSec);
    this.nextStartSec += AUDIO_FRAMES / this.audioContext.sampleRate;
  }
}

class Emulator {
  constructor(module, romBuffer, joypad, canvas, audioContext) {
    this.module = module;
    this.joypad = joypad;

    // binjgb は ROM の大きさが 32KiB 単位であることを前提にする。
    const size = (romBuffer.byteLength + 0x7fff) & ~0x7fff;
    this.romPtr = module._malloc(size);
    wasmBytes(module, this.romPtr, size).fill(0).set(new Uint8Array(romBuffer));

    // ROM ヘッダーの GBC フラグを見て、binjgb がゲームボーイカラーとして起動する。
    this.handle = module._emulator_new_simple(
      this.romPtr,
      size,
      audioContext.sampleRate,
      AUDIO_FRAMES,
      CGB_COLOR_CURVE,
    );
    if (this.handle === 0) {
      throw new Error("ROM を読み込めませんでした。");
    }

    // binjgb は、ボタン状態を読むたびに入力履歴をこのバッファへ記録する。
    this.joypadBuffer = module._joypad_new();
    module._emulator_set_default_joypad_callback(this.handle, this.joypadBuffer);

    this.screen = new Screen(module, this.handle, canvas);
    this.sound = new Sound(module, this.handle, audioContext);
    this.lastFrameSec = 0;
  }

  start() {
    requestAnimationFrame((ms) => this.onAnimationFrame(ms));
  }

  onAnimationFrame(nowMs) {
    requestAnimationFrame((ms) => this.onAnimationFrame(ms));

    const nowSec = nowMs / 1000;
    const deltaSec = Math.min(
      Math.max(nowSec - (this.lastFrameSec || nowSec), 0),
      MAX_UPDATE_SEC,
    );
    this.lastFrameSec = nowSec;

    this.applyJoypad();
    this.runUntil(this.ticks() + deltaSec * CPU_TICKS_PER_SECOND);
    this.screen.draw();
  }

  applyJoypad() {
    for (const button of Object.values(Button)) {
      this.module[`_set_joyp_${button}`](
        this.handle,
        this.joypad.isPressed(button) ? 1 : 0,
      );
    }
  }

  ticks() {
    return this.module._emulator_get_ticks_f64(this.handle);
  }

  runUntil(ticks) {
    for (;;) {
      const event = this.module._emulator_run_until_f64(this.handle, ticks);
      if (event & EVENT_NEW_FRAME) {
        this.screen.copyFrame();
      }
      if (event & EVENT_AUDIO_BUFFER_FULL) {
        this.sound.pushBuffer();
      }
      if (event & EVENT_UNTIL_TICKS) {
        return;
      }
    }
  }
}

function enableSoundOnFirstGesture(audioContext) {
  const resume = () => {
    audioContext.resume();
    for (const type of ["keydown", "pointerdown"]) {
      window.removeEventListener(type, resume, true);
    }
  };
  for (const type of ["keydown", "pointerdown"]) {
    window.addEventListener(type, resume, true);
  }
}

async function showBuildId(element) {
  try {
    const response = await fetch("build-id.txt", { cache: "no-store" });
    if (response.ok) {
      element.textContent = `build ${(await response.text()).trim()}`;
    }
  } catch {
    // 手元確認などで build-id.txt が無い場合は表示しない。
  }
}

async function main() {
  const canvas = document.getElementById("screen");
  const status = document.getElementById("status");
  suppressBrowserGestures([document.getElementById("controls"), canvas]);
  showBuildId(document.getElementById("build-id"));

  try {
    const audioContext = new AudioContext();
    enableSoundOnFirstGesture(audioContext);

    const [module, romResponse] = await Promise.all([
      Binjgb(),
      fetch(ROM_PATH, { cache: "no-store" }),
    ]);
    if (!romResponse.ok) {
      throw new Error(`${ROM_PATH} を取得できませんでした（HTTP ${romResponse.status}）。`);
    }

    const joypad = new Joypad();
    new KeyboardInput(joypad);
    const controls = document.getElementById("controls");
    new TouchInput(joypad, controls);
    highlightPressedButtons(joypad, controls);

    const emulator = new Emulator(
      module,
      await romResponse.arrayBuffer(),
      joypad,
      canvas,
      audioContext,
    );
    emulator.start();
    status.textContent = "";
  } catch (error) {
    status.textContent = `起動できませんでした：${error.message}`;
    throw error;
  }
}

main();
