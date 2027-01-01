'use strict';
define(function (require) {
  return require('play/synth/vocal')({
    folder: 'choir',
    notes: {As2:46, D3:50, Fs3:54, As3:58, D4:62, Fs4:66, As4:70, D5:74, Fs5:78},
    layers: 2, softVel: 0.6, softGain: 0.8, // Both layers are loudness matched
    gain: 0.45,
    oct: 4,
    loopOf: () => [1.48, 4.48],
  })
});
