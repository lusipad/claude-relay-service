// Use the checked-in defaults for all import depths, including fresh source archives.
// Avoid resolving the same configuration as both a virtual module and a real file.
module.exports = {
  moduleNameMapper: {
    '^(?:\\.\\./)+config/config(?:\\.js)?$': '<rootDir>/config/config.example.js'
  }
}
