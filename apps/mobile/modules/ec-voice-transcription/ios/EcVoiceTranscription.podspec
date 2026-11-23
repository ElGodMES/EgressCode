Pod::Spec.new do |s|
  s.name = 'EcVoiceTranscription'
  s.version = '1.0.0'
  s.summary = 'Local recording conversion for Egress Code dictation.'
  s.author = 'Egress Code'
  s.homepage = 'https://github.com/ElGodMES/EgressCode'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AudioToolbox'
end
