# Limut

Live coding music and visuals in the browser. Inspired by FoxDot with a desire to make it more accessible by running in any modern browser with no installation. Approach to visuals inspired by Crash Server's `video` player, and shadertoy :-)

# Documentation

Documentation is available in the page itself, underneath the console.

# Try it

Try it at https://sdclibbery.github.io/limut/

Example limut code can be pasted into the editor to see what Limut can do; this can be found on the page under the editor and console windows, or there are many examples (including some technical tests) at https://github.com/sdclibbery/limut/blob/master/examples.limut

Please report problems / bugs / browser issues etc as github issues at https://github.com/sdclibbery/limut/issues

# Releases and breaking changes

Normal development should be backwards compatible. There is no specific log of added functionality (apart from the commit log).

Occasionally, breaking changes are introduced; when this happens, a new github release is produced: https://github.com/sdclibbery/limut/releases to document the upgrade path for user code.

# Electron app

Limut can be run as a website, or packaged into a desktop web app. With npm installed, run `npm install` to install electron, and then `npm start` to run the electron app. There are no prepackaged versions available at present (pull requests welcome).

# Code Editor

Limut uses the CodeMirror editor (https://codemirror.net). This provides syntax coloring.

# Development

Run locally by firing up `./server.sh` and connecting a browser to http://localhost:8000/?test . The unit tests run on page load when the `?test` url parameter is present; view output in the browser console.

# Samples

Piano sounds: https://archive.org/details/SalamanderGrandPianoV3

Limut's audio files have been copied from FoxDot (https://github.com/Qirky/FoxDot), where they were obtained from a number of sources. Here's a list of thanks for the unknowing creators of FoxDot's sample archive.

    Legowelt Sample Kits
    Game Boy Drum Kit
    A number of sounds courtesy of Mike Hodnick's live coded album, Expedition
    Many samples have been obtained from http://freesound.org and have been placed in the public domain via the Creative Commons 0 License: http://creativecommons.org/publicdomain/zero/1.0/ - thank you to the original creators
    Other samples have come from the Dirt Sample Engine which is part of the TidalCycles live coding language created by Yaxu - another huge amount of thanks.

The piano samples (`sample/salamander`) are from the Salamander Grand Piano V3 by Alexander Holm, licensed under Creative Commons Attribution 3.0: https://creativecommons.org/licenses/by/3.0/

The guitar samples (`sample/guitar`) are from FreePats FSBS Electric Guitar Direct (http://freepats.zenvoid.org/ElectricGuitar/clean-electric-guitar.html), published under the Creative Commons CC0 1.0 public domain dedication.

The guitar release and muted string noises (`sample/guitar/noise`) are from Karoryfer Samples Shinyguitar (https://github.com/sfzinstruments/karoryfer.shinyguitar), CC0 1.0.

The singing samples are derived from VocalSet (Wilkins, Seetharaman, Wahl, Pardo 2018, https://doi.org/10.5281/zenodo.1442513), licensed under Creative Commons Attribution 4.0: https://creativecommons.org/licenses/by/4.0/. Please keep this credit if you redistribute them, and credit VocalSet in music made with them.

- `sample/choir` is from epic-choir by thepok (https://github.com/thepok/epic-choir), itself made from VocalSet, CC BY 4.0. Changes: a selection of the notes, retuned, trimmed, level matched, looped and converted to mp3.
- `sample/vocalist` is cut from VocalSet singers male3 and female8. Changes: single notes extracted, pitch straightened and retuned, sustains extended from their own audio, tone and level matched, looped and converted to mp3.

If you feel I've used a sample where I shouldn't have, please get in touch!

# Waveforms

Some waveform tables are taken from the Web Audio Samples repo, under the Apache license: https://github.com/GoogleChromeLabs/web-audio-samples

The Adventure Kid WaveForms are included for use as wavetable samples.

The WaveEdit Online wave tables are included.

# Shaders

Many shaders are based on ones from https://www.shadertoy.com/ , and the shadertoy synth uses the Shadertoy.com API to load shaders directly from shadertoy.
