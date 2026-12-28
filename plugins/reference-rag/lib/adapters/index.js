'use strict';

const { EmbeddedRemoteProcessAdapter } = require('./embedded-remote');
const { ExternalEndpointAdapter } = require('./external-endpoint');
const { DockerSidecarAdapter } = require('./docker-sidecar');

function createAdapter(mode, options = {}) {
  switch (mode) {
    case 'external-endpoint':
      return new ExternalEndpointAdapter(options);
    case 'docker-sidecar':
      return new DockerSidecarAdapter(options);
    case 'embedded-remote':
    default:
      return new EmbeddedRemoteProcessAdapter(options);
  }
}

module.exports = {
  createAdapter,
  EmbeddedRemoteProcessAdapter,
  ExternalEndpointAdapter,
  DockerSidecarAdapter
};
