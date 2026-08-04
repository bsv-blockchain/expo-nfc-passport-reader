module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    // Required by react-native-vision-camera frame processors, which the live MRZ
    // scanner uses. Harmless for the rest of the app.
    plugins: ['react-native-worklets-core/plugin'],
  };
};
