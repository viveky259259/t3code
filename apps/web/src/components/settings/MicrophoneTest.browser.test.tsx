import { microphone } from "@t3tools/client-runtime/voice-input";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { MicrophoneTest } from "./MicrophoneTest";

it("does not open a second capture while voice input holds the microphone", async () => {
  const dictation = microphone.acquire({ owner: "thread", purpose: "dictation", stop: () => {} });
  if ("busy" in dictation) throw new Error("expected a lease");
  using cleanup = new DisposableStack();
  cleanup.defer(() => dictation.release());
  using getUserMedia = vi.spyOn(navigator.mediaDevices, "getUserMedia");
  await using screen = await render(
    <MicrophoneTest microphoneId="" onMicrophoneAccess={() => {}} />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Record" }));
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Voice input is using the microphone. Finish it, then test again.");
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(microphone.getSnapshot().holder?.purpose).toBe("dictation");
});

it("holds the microphone while testing and gives it back on unmount", async () => {
  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockReturnValue(new Promise<MediaStream>(() => {}));
  await using screen = await render(
    <MicrophoneTest microphoneId="" onMicrophoneAccess={() => {}} />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Record" }));
  await expect.element(screen.getByRole("status")).toHaveTextContent("Opening microphone…");
  expect(microphone.getSnapshot().holder).toMatchObject({ purpose: "mic-test" });
  await screen.unmount();
  expect(microphone.getSnapshot().holder).toBeNull();
});
