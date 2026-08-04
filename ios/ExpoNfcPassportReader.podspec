require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'ExpoNfcPassportReader'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = package['author']
  s.homepage       = package['homepage']
  s.platforms      = {
    :ios => '16.4'
  }
  s.source         = { git: package['repository'] }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # The eMRTD/CoreNFC stack. Consumed as a dependency rather than vendored: it
  # is MIT, actively maintained, and pins its own OpenSSL-Universal, so we
  # neither carry ~7k lines of copied Swift nor fight over the OpenSSL version.
  s.dependency 'NFCPassportReader', '~> 2.3'

  # CoreNFC is weak-linked so the library still loads on hardware without it.
  s.xcconfig = { 'OTHER_LDFLAGS' => '-weak_framework CoreNFC' }

  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }

  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'

  # Bundled CSCA master list used for Passive Authentication.
  s.resource_bundles = {
    'ExpoNfcPassportReaderAssets' => ['assets/**/*']
  }
end
