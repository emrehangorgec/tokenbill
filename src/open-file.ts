import { spawn } from "node:child_process";

interface OpenCommand {
  command: string;
  args: string[];
  /** The arguments are already quoted for cmd.exe. */
  verbatim?: boolean;
}

/** The command that opens a local file with the default app of each system. */
export function openCommand(file: string, platform: NodeJS.Platform = process.platform): OpenCommand {
  if (platform === "win32") {
    // `start` is built into cmd.exe. The quotes keep an & in the path from ending the command, and
    // the empty pair is the window title, which `start` would otherwise take from the path.
    return {
      command: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"start "" "${file}""`],
      verbatim: true,
    };
  }
  return { command: platform === "darwin" ? "open" : "xdg-open", args: [file] };
}

/**
 * Hands the file to the system and does not wait: xdg-open can stay in the
 * foreground until the browser closes. `onError` runs if there is no opener.
 */
export function openFile(file: string, onError: () => void): void {
  const { command, args, verbatim } = openCommand(file);
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
  });
  child.on("error", onError);
  child.unref();
}
