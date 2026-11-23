// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - PowerShell is one process per call, killed on a deadline.
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";

const MAX_IMAGE_EDGE = 1280;

export class ComputerUseFailure extends Schema.TaggedError<ComputerUseFailure>()(
  "ComputerUseFailure",
  { message: Schema.String },
) {}

const isComputerUseFailure = Schema.is(ComputerUseFailure);

export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
}

export interface ScreenRect {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
}

/** Map a point on the screenshot the agent saw onto the primary screen. */
export function scaleToScreen(
  point: ScreenPoint,
  image: { readonly width: number; readonly height: number },
  screen: ScreenRect,
): ScreenPoint {
  if (image.width < 1 || image.height < 1 || screen.width < 1 || screen.height < 1) {
    throw new ComputerUseFailure({ message: "Screenshot dimensions are missing." });
  }
  return {
    x: Math.round(screen.originX + (point.x * screen.width) / image.width),
    y: Math.round(screen.originY + (point.y * screen.height) / image.height),
  };
}

const NAMED_KEYS: Readonly<Record<string, number>> = {
  enter: 0x0d,
  return: 0x0d,
  escape: 0x1b,
  esc: 0x1b,
  tab: 0x09,
  backspace: 0x08,
  delete: 0x2e,
  left: 0x25,
  right: 0x27,
  up: 0x26,
  down: 0x28,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  space: 0x20,
};

const MODIFIERS: Readonly<Record<string, number>> = {
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  shift: 0x10,
  win: 0x5b,
  meta: 0x5b,
};

/** `ctrl+alt+p` becomes modifier virtual keys, then the key itself. */
export function parseKeyChord(chord: string): {
  readonly modifiers: readonly number[];
  readonly key: number;
} {
  const parts = chord
    .trim()
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new ComputerUseFailure({ message: "Key chord is empty." });
  }
  const modifiers: number[] = [];
  let key: number | undefined;
  for (const part of parts) {
    const modifier = MODIFIERS[part];
    if (modifier !== undefined) {
      modifiers.push(modifier);
      continue;
    }
    if (key !== undefined) {
      throw new ComputerUseFailure({ message: `Key chord has two keys: ${chord}` });
    }
    key = virtualKey(part);
  }
  if (key === undefined) {
    throw new ComputerUseFailure({ message: `Key chord ${chord} has no key.` });
  }
  return { modifiers, key };
}

function virtualKey(part: string): number {
  const named = NAMED_KEYS[part];
  if (named !== undefined) return named;
  const functionKey = /^f(\d{1,2})$/.exec(part);
  if (functionKey) {
    const index = Number(functionKey[1]);
    if (index >= 1 && index <= 12) return 0x70 + index - 1;
  }
  if (part.length === 1) {
    const code = part.toUpperCase().charCodeAt(0);
    if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90)) return code;
  }
  throw new ComputerUseFailure({ message: `Unknown key "${part}".` });
}

interface ComputerResponse {
  readonly ok: boolean;
  readonly message?: string;
  readonly width?: number;
  readonly height?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly physicalWidth?: number;
  readonly physicalHeight?: number;
  readonly png?: string;
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)]
public struct EcPoint { public int X; public int Y; }
[StructLayout(LayoutKind.Sequential)]
public struct EcCursorInfo {
  public int cbSize;
  public int flags;
  public IntPtr hCursor;
  public EcPoint ptScreenPos;
}
public static class EcComputer {
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out EcPoint point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref EcCursorInfo info);
  [DllImport("user32.dll")] public static extern bool DrawIcon(IntPtr hdc, int x, int y, IntPtr hIcon);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public const uint LEFTDOWN = 0x0002;
  public const uint LEFTUP = 0x0004;
  public const uint RIGHTDOWN = 0x0008;
  public const uint RIGHTUP = 0x0010;
  public const uint WHEEL = 0x0800;
  public const uint KEYUP = 0x0002;
}
'@
function Move-Cursor([int]$x, [int]$y) {
  $from = New-Object EcPoint
  [void][EcComputer]::GetCursorPos([ref]$from)
  $steps = 16
  for ($i = 1; $i -le $steps; $i++) {
    $nx = [int]($from.X + ($x - $from.X) * $i / $steps)
    $ny = [int]($from.Y + ($y - $from.Y) * $i / $steps)
    [void][EcComputer]::SetCursorPos($nx, $ny)
    Start-Sleep -Milliseconds 18
  }
  [void][EcComputer]::SetCursorPos($x, $y)
  Start-Sleep -Milliseconds 120
}
$req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:EC_COMPUTER_USE)) | ConvertFrom-Json
function Emit($obj) { Write-Output ($obj | ConvertTo-Json -Compress) }
switch ($req.op) {
  'bounds' {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    Emit @{ ok = $true; originX = $bounds.X; originY = $bounds.Y; physicalWidth = $bounds.Width; physicalHeight = $bounds.Height }
  }
  'screenshot' {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $full = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $g = [System.Drawing.Graphics]::FromImage($full)
    $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $cursor = New-Object EcCursorInfo
    $cursor.cbSize = [Runtime.InteropServices.Marshal]::SizeOf([type][EcCursorInfo])
    if ([EcComputer]::GetCursorInfo([ref]$cursor) -and $cursor.hCursor -ne [IntPtr]::Zero) {
      $hdc = $g.GetHdc()
      [void][EcComputer]::DrawIcon($hdc, $cursor.ptScreenPos.X - $bounds.X, $cursor.ptScreenPos.Y - $bounds.Y, $cursor.hCursor)
      $g.ReleaseHdc($hdc)
    }
    $g.Dispose()
    $edge = [Math]::Max($full.Width, $full.Height)
    $scale = 1.0
    if ($edge -gt ${MAX_IMAGE_EDGE}) { $scale = ${MAX_IMAGE_EDGE} / $edge }
    $w = [Math]::Max(1, [int][Math]::Round($full.Width * $scale))
    $h = [Math]::Max(1, [int][Math]::Round($full.Height * $scale))
    $out = New-Object System.Drawing.Bitmap $w, $h
    $og = [System.Drawing.Graphics]::FromImage($out)
    $og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $og.DrawImage($full, 0, 0, $w, $h)
    $og.Dispose(); $full.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $out.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $out.Dispose()
    Emit @{ ok = $true; width = $w; height = $h; originX = $bounds.X; originY = $bounds.Y; physicalWidth = $bounds.Width; physicalHeight = $bounds.Height; png = [Convert]::ToBase64String($ms.ToArray()) }
  }
  'click' {
    Move-Cursor ([int]$req.x) ([int]$req.y)
    $down = $(if ($req.button -eq 'right') { [EcComputer]::RIGHTDOWN } else { [EcComputer]::LEFTDOWN })
    $up = $(if ($req.button -eq 'right') { [EcComputer]::RIGHTUP } else { [EcComputer]::LEFTUP })
    $count = [Math]::Max(1, [int]$req.count)
    for ($i = 0; $i -lt $count; $i++) {
      [EcComputer]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      [EcComputer]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      if ($i + 1 -lt $count) { Start-Sleep -Milliseconds 60 }
    }
    Emit @{ ok = $true }
  }
  'scroll' {
    if ($null -ne $req.x) { Move-Cursor ([int]$req.x) ([int]$req.y) }
    [EcComputer]::mouse_event([EcComputer]::WHEEL, 0, 0, [int]$req.delta, [UIntPtr]::Zero)
    Emit @{ ok = $true }
  }
  'key' {
    foreach ($vk in $req.down) { [EcComputer]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero) }
    [array]::Reverse($req.down)
    foreach ($vk in $req.down) { [EcComputer]::keybd_event([byte]$vk, 0, [EcComputer]::KEYUP, [UIntPtr]::Zero) }
    Emit @{ ok = $true }
  }
  'type' {
    $text = [string]$req.text
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $text.ToCharArray()) {
      switch ($ch) {
        '+' { [void]$sb.Append('{+}') }
        '^' { [void]$sb.Append('{^}') }
        '%' { [void]$sb.Append('{%}') }
        '~' { [void]$sb.Append('{~}') }
        '{' { [void]$sb.Append('{{}') }
        '}' { [void]$sb.Append('{}}') }
        default { [void]$sb.Append($ch) }
      }
    }
    [System.Windows.Forms.SendKeys]::SendWait($sb.ToString())
    Emit @{ ok = $true }
  }
  default { throw "Unknown computer op $($req.op)" }
}
`;

const runRequest = Effect.fn("computerUse.runRequest")(function* (request: unknown) {
  if ((yield* HostProcess.Platform) !== "win32") {
    return yield* Effect.fail(
      new ComputerUseFailure({
        message: "Computer use runs on the Windows desktop this server is on.",
      }),
    );
  }
  return yield* Effect.tryPromise({
    try: () =>
      new Promise<ComputerResponse>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT],
          {
            windowsHide: true,
            env: {
              ...process.env,
              EC_COMPUTER_USE: Buffer.from(JSON.stringify(request), "utf8").toString("base64"),
            },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("Computer use timed out."));
        }, 20_000);
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          const line = stdout
            .split(/\r?\n/)
            .map((entry) => entry.trim())
            .findLast((entry) => entry.startsWith("{"));
          if (!line) {
            reject(new Error(stderr.trim() || stdout.trim() || `Computer use exited ${code}.`));
            return;
          }
          try {
            resolve(JSON.parse(line) as ComputerResponse);
          } catch (cause) {
            reject(cause instanceof Error ? cause : new Error(String(cause)));
          }
        });
      }),
    catch: (cause) =>
      new ComputerUseFailure({
        message: cause instanceof Error ? cause.message : "Computer use failed.",
      }),
  }).pipe(
    Effect.filterOrFail(
      (response) => response.ok,
      (response) => new ComputerUseFailure({ message: response.message ?? "Computer use failed." }),
    ),
  );
});

export interface DesktopShot {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly screen: ScreenRect;
}

export const capturePrimaryScreen = Effect.fn("computerUse.capturePrimaryScreen")(function* () {
  const response = yield* runRequest({ op: "screenshot" });
  if (!response.png || !response.width || !response.height) {
    return yield* new ComputerUseFailure({ message: "The desktop screenshot was empty." });
  }
  return {
    png: Buffer.from(response.png, "base64"),
    width: response.width,
    height: response.height,
    screen: {
      originX: response.originX ?? 0,
      originY: response.originY ?? 0,
      width: response.physicalWidth ?? response.width,
      height: response.physicalHeight ?? response.height,
    },
  } satisfies DesktopShot;
});

export const clickScreen = Effect.fn("computerUse.clickScreen")(function* (input: {
  readonly x: number;
  readonly y: number;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
  readonly button?: "left" | "right";
  readonly count?: number;
}) {
  const point = yield* screenPoint(input);
  yield* runRequest({
    op: "click",
    x: point.x,
    y: point.y,
    button: input.button ?? "left",
    count: input.count ?? 1,
  });
});

export const scrollScreen = Effect.fn("computerUse.scrollScreen")(function* (input: {
  readonly ticks: number;
  readonly x?: number;
  readonly y?: number;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}) {
  const positioned = input.x !== undefined && input.y !== undefined;
  const point = positioned
    ? yield* screenPoint({
        x: input.x!,
        y: input.y!,
        ...(input.imageWidth === undefined ? {} : { imageWidth: input.imageWidth }),
        ...(input.imageHeight === undefined ? {} : { imageHeight: input.imageHeight }),
      })
    : undefined;
  yield* runRequest({
    op: "scroll",
    delta: Math.trunc(input.ticks) * 120,
    ...(point ? { x: point.x, y: point.y } : {}),
  });
});

export const pressKeys = Effect.fn("computerUse.pressKeys")(function* (chord: string) {
  const parsed = yield* Effect.try({
    try: () => parseKeyChord(chord),
    catch: (cause) =>
      isComputerUseFailure(cause)
        ? cause
        : new ComputerUseFailure({ message: "Key chord is not valid." }),
  });
  yield* runRequest({ op: "key", down: [...parsed.modifiers, parsed.key] });
});

export const typeText = Effect.fn("computerUse.typeText")(function* (text: string) {
  if (text.length === 0) {
    return yield* new ComputerUseFailure({ message: "There is no text to type." });
  }
  if (text.length > 2_000) {
    return yield* new ComputerUseFailure({ message: "Type at most 2000 characters at a time." });
  }
  yield* runRequest({ op: "type", text });
});

const screenPoint = Effect.fn("computerUse.screenPoint")(function* (input: {
  readonly x: number;
  readonly y: number;
  readonly imageWidth?: number;
  readonly imageHeight?: number;
}) {
  const imageWidth = input.imageWidth;
  const imageHeight = input.imageHeight;
  if (imageWidth === undefined || imageHeight === undefined) {
    return { x: Math.round(input.x), y: Math.round(input.y) };
  }
  const bounds = yield* runRequest({ op: "bounds" });
  return yield* Effect.try({
    try: () =>
      scaleToScreen(
        { x: input.x, y: input.y },
        { width: imageWidth, height: imageHeight },
        {
          originX: bounds.originX ?? 0,
          originY: bounds.originY ?? 0,
          width: bounds.physicalWidth ?? imageWidth,
          height: bounds.physicalHeight ?? imageHeight,
        },
      ),
    catch: (cause) =>
      isComputerUseFailure(cause)
        ? cause
        : new ComputerUseFailure({ message: "Screenshot dimensions are missing." }),
  });
});
