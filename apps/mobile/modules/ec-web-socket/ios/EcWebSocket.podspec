Pod::Spec.new do |s|
  s.name = 'EcWebSocket'
  s.version = '1.0.0'
  s.summary = 'WebSocket client with permessage-deflate for Egress Code mobile.'
  s.description = 'React Native ships SocketRocket on iOS, which never negotiates compression. This module dials the EC server through URLSessionWebSocketTask, which offers permessage-deflate on its own.'
  s.author = 'Egress Code'
  s.homepage = 'https://github.com/ElGodMES/EgressCode'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
