package app.hueconfig

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.viewmodel.compose.viewModel
import app.hueconfig.ui.Bg
import app.hueconfig.ui.HueTheme
import app.hueconfig.ui.OverviewScreen
import app.hueconfig.ui.RemotesScreen
import app.hueconfig.ui.SetupScreen

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            HueTheme {
                Surface(Modifier.fillMaxSize(), color = Bg) {
                    val vm: HueViewModel = viewModel()
                    val s by vm.ui.collectAsState()
                    if (s.showSetup || !s.configured) SetupScreen(vm)
                    else if (s.view == "remotes") RemotesScreen(vm)
                    else OverviewScreen(vm)
                }
            }
        }
    }
}
