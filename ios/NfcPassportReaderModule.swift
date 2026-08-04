import ExpoModulesCore

public class NfcPassportReaderModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NfcPassportReader")

    Events("onChange")

    AsyncFunction("setValueAsync") { (value: String) in
      self.sendEvent("onChange", [
        "value": value
      ])
    }
  }
}
