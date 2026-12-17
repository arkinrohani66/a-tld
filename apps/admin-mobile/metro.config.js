// Metro resolves the hoisted dependencies from the monorepo root, while the
// app itself stays this directory: projectRoot pins the entry (index.js).
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);
config.projectRoot = projectRoot;
config.watchFolders = [workspaceRoot];

module.exports = config;
