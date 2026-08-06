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

  # Declared because MasterListFile.swift imports OpenSSL directly, to verify a
  # signed ICAO .ml master list with CMS_verify. It would probably resolve anyway
  # as a transitive dependency, but relying on another pod's module happening to
  # be in the search path is how builds break on someone else's machine.
  #
  # Intentionally unversioned: NFCPassportReader pins an exact version, and a
  # second constraint here could only ever conflict with it.
  s.dependency 'OpenSSL-Universal'

  # CoreNFC is weak-linked so the library still loads on hardware without it.
  s.xcconfig = { 'OTHER_LDFLAGS' => '-weak_framework CoreNFC' }

  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES'
  }

  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'

  # Bundled CSCA master list, and the ICAO anchor used to verify signed updates.
  #
  # Restricted to *.pem so documentation living in assets/ is not shipped inside
  # the app. Note this glob is resolved when `pod install` runs: an asset added
  # afterwards is silently absent from the built bundle until it runs again.
  s.resource_bundles = {
    'ExpoNfcPassportReaderAssets' => ['assets/*.pem']
  }
end
