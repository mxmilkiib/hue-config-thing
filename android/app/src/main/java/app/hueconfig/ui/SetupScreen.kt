package app.hueconfig.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hueconfig.HueViewModel

// First-run bridge config: IP + v1 username are required; the v2 app key
// falls back to the username. HA fields are optional.
@Composable
fun SetupScreen(vm: HueViewModel) {
    var ip by remember { mutableStateOf(vm.config.bridgeIp) }
    var user by remember { mutableStateOf(vm.config.apiUser) }
    var appKey by remember { mutableStateOf(vm.config.appKey) }
    var clientkey by remember { mutableStateOf(vm.config.clientkey) }
    var haUrl by remember { mutableStateOf(vm.config.haUrl) }
    var haToken by remember { mutableStateOf(vm.config.haToken) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
    ) {
        Text("hue-config-thing", color = TextC, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
        Text("Bridge connection", color = TextDim, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp, bottom = 14.dp))

        Field("Bridge IP", ip) { ip = it }
        Field("v1 username (CLIP API key)", user) { user = it }
        Field("v2 hue-application-key (blank = same as v1)", appKey) { appKey = it }
        Field("clientkey (optional, entertainment)", clientkey) { clientkey = it }
        Field("Home Assistant URL (optional)", haUrl) { haUrl = it }
        Field("HA token (optional)", haToken, secret = true) { haToken = it }

        vm.ui.collectAsState().value.error?.let {
            Text(it, color = Danger, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp))
        }

        Button(
            onClick = {
                vm.config.bridgeIp = ip
                vm.config.apiUser = user
                vm.config.appKey = appKey
                vm.config.clientkey = clientkey
                vm.config.haUrl = haUrl
                vm.config.haToken = haToken
                vm.saveConfig()
            },
            enabled = ip.isNotBlank() && user.isNotBlank(),
            colors = ButtonDefaults.buttonColors(containerColor = Accent, contentColor = Bg),
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 16.dp),
        ) { Text("Save & Connect") }
    }
}

@Composable
private fun Field(label: String, value: String, secret: Boolean = false, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label, fontSize = 11.sp) },
        singleLine = true,
        visualTransformation = if (secret) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
    )
}
