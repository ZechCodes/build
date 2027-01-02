# Set up transcription

Speak into your microphone and get a draft you can edit before you send it.

Sign in to Build and keep a paired computer connected.
The built-in transcriber understands English only. It needs an internet
connection for the download.

## Use the built-in transcriber

1. Press the ring at the bottom right of Build. Open **App settings** and choose **Transcription**.
2. Under **Device**, choose the computer that will turn your speech into text. It may already be selected.
3. In the setup section below, set **Transcriber** to **Built in**. The default is **Server**.
4. Check the download size, disk space and memory shown. Press **Download** and wait for **Installed on** followed by the computer’s name.
5. Press **Save and test**. Look for “The test passed. The transcriber works.” This checks a second of silence. It doesn’t test your microphone.
6. At the top, set **Turn recordings into text** to **Always**. If Build asks, press **Turn it on**.

Your choice applies to every chat and task in this browser. To keep voice
messages for models that accept them, choose **When the model can’t take audio**
instead.

Transcription starts off on a new computer. Turning it on also affects other
browsers set to **As set on each device**. For chats on that computer, they
now transcribe when the model can’t take audio.

## Where the audio goes

Your browser sends the audio to the computer you chose, even for a chat on
another computer. The built-in transcriber runs there and sends no audio
onward. Its settings and downloaded files stay on that computer.

WebRTC encrypts the audio end to end. On hosted HTTPS, audio is encrypted in
transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.
With personal HTTPS, who can read it depends on where the secure
connection ends.

## Try it in a chat

Press the microphone (**Dictate a message**). Allow microphone access if asked.
Say “Write a short summary.” You may see words as you speak. Press the waveform
(**Stop dictation**) or the square (**Stop recording**).

Your words should appear at the end of the message field. Edit them or clear
the field. When you send the message, the agent gets the text alone.

## Use a custom command

If you already have a transcription program, you can skip the download.
Use a program you trust. It gets a temporary WAV file and can save the audio
or send it elsewhere. It must print only the transcript to standard output.

1. In **App settings** → **Transcription**, choose the **Device** where the program is installed.
2. Set **Transcriber** to **Command**. In **Program**, enter the full path to the executable, such as `/usr/local/bin/transcribe`. Build runs it directly without a shell.
3. In **Arguments, one per line**, put `{audio}` where the program expects the WAV file. Leave the field blank if the file is its only argument. Without `{audio}`, Build adds the path last.
4. Press **Save and test**. Set **Turn recordings into text** to **Always** and press **Turn it on** if asked.
5. Repeat the chat test. With a command, the text appears after you press **Stop recording**.

## If it doesn’t work

- **No microphone access?** Allow Build to use the microphone in your browser or system settings. Close other apps using it.
- **You get a recording instead of text?** Check that **Always** is selected in this browser. If you see **Not saved**, fix the problem shown and press **Try again**.
- **Device offline?** Keep the page open, reconnect the chosen computer and press **Retry** on the recording. Build won’t try another device.
- **Command fails?** Check that the program can finish successfully even on silence. Run it in the foreground and wait for any helpers. On Linux x86-64 and ARM64, avoid commands that need `sudo`, a setuid helper or a detached child process.
