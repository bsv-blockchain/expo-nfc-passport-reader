package org.bsvblockchain.nfcpassportreader

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class NfcPassportReaderModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("NfcPassportReader")

    Events("onChange")

    AsyncFunction("setValueAsync") { value: String ->
      sendEvent("onChange", mapOf(
        "value" to value
      ))
    }
  }
}
