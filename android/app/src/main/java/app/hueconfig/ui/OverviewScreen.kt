package app.hueconfig.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hueconfig.HueViewModel
import app.hueconfig.SceneEntry
import app.hueconfig.data.HueGroup
import app.hueconfig.data.HueLight
import app.hueconfig.data.HueScene
import app.hueconfig.data.LightState
import kotlinx.serialization.json.JsonObject
import kotlin.math.roundToInt

val KindColors = mapOf(
    "palette" to Color(0xFF4ECDC4), "builtin" to Color(0xFF6FA8DC), "he-effect" to Color(0xFFE06666),
    "he-anim" to Color(0xFFF6B26B), "custom" to Color(0xFF93C47D), "sequence" to Color(0xFFB4A7D6),
)

@Composable
fun OverviewScreen(vm: HueViewModel) {
    val s by vm.ui.collectAsState()
    Column(Modifier.fillMaxSize().background(Bg)) {
        HeaderBar(s.lastRefresh, s.loading, s.view, vm::selectView, onRefresh = vm::refresh, onSettings = vm::openSetup)
        s.error?.let {
            Text(it, color = Danger, fontSize = 11.sp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        }
        if (s.lights.isEmpty() && s.loading) {
            Text("Loading bridge state...", color = TextDim, fontSize = 12.sp, modifier = Modifier.padding(20.dp))
            return@Column
        }
        val gid = s.selectedRoom
        val group = gid?.let { s.groups[it] }

        Column(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 12.dp)) {
            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())) {
                RoomSelector(s.groups, s.lights, gid, vm)
                if (group != null && gid != null) {
                    RoomControls(gid, group, s.lights, vm)
                    LightGrid(group, s.lights, vm)
                }
            }
            if (group != null && gid != null) SceneArea(vm, s, gid, Modifier.weight(1f))
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HeaderBar(
    lastRefresh: String, loading: Boolean, view: String, onSelectView: (String) -> Unit,
    onRefresh: () -> Unit, onSettings: () -> Unit,
) {
    FlowRow(
        Modifier.fillMaxWidth().background(Surface).padding(horizontal = 12.dp, vertical = 8.dp),
        itemVerticalAlignment = Alignment.CenterVertically,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text("hue-config-thing", color = TextC, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.width(10.dp))
        ViewTab("Rooms", view == "rooms") { onSelectView("rooms") }
        ViewTab("Remotes", view == "remotes") { onSelectView("remotes") }
        Spacer(Modifier.weight(1f))
        if (lastRefresh.isNotEmpty()) Text(lastRefresh, color = TextDimmer, fontSize = 10.sp)
        TextBtn(if (loading) "..." else "Refresh", onRefresh)
        TextBtn("Setup", onSettings)
    }
}

@Composable
private fun ViewTab(label: String, selected: Boolean, onClick: () -> Unit) {
    Text(
        label, color = if (selected) TextC else TextDimmer, fontSize = 11.sp,
        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        modifier = Modifier
            .clip(RoundedCornerShape(3.dp))
            .background(if (selected) AccentSoft else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(10.dp),
    )
}

@Composable
private fun TextBtn(label: String, onClick: () -> Unit) {
    Text(
        label, color = Accent, fontSize = 12.sp,
        modifier = Modifier
            .clip(RoundedCornerShape(3.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 4.dp),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RoomSelector(
    groups: Map<String, HueGroup>, lights: Map<String, HueLight>,
    selected: String?, vm: HueViewModel,
) {
    FlowRow(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        maxItemsInEachRow = 2,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for ((gid, g) in groups) {
            if (g.type == "Entertainment") continue
            val sel = gid == selected
            val onCount = g.lights.count { lights[it]?.state?.on == true }
            Column(
                Modifier
                    .widthIn(min = 148.dp)
                    .weight(1f)
                    .clip(RoundedCornerShape(3.dp))
                    .background(if (sel) AccentSoft else Surface2)
                    .border(1.dp, if (sel) Accent else Border, RoundedCornerShape(3.dp))
                    .clickable { vm.selectRoom(gid) }
                    .padding(horizontal = 10.dp, vertical = 9.dp),
            ) {
                Text(g.name, color = TextC, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("$onCount/${g.lights.size}", color = TextDim, fontSize = 9.sp)
                    Spacer(Modifier.width(6.dp))
                    for (lid in g.lights.take(12)) {
                        lights[lid]?.let {
                            Box(Modifier.padding(horizontal = 1.dp).size(6.dp).clip(RoundedCornerShape(3.dp)).background(lightColor(it.state)))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RoomControls(gid: String, g: HueGroup, lights: Map<String, HueLight>, vm: HueViewModel) {
    val onLights = g.lights.filter { lights[it]?.state?.on == true }
    val avgBri = if (onLights.isNotEmpty())
        onLights.map { lights[it]?.state?.bri ?: 0 }.average().roundToInt()
    else (g.action["bri"]?.toString()?.trim('"')?.toIntOrNull() ?: 128)
    var briDrag by remember { mutableStateOf<Float?>(null) }
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(vertical = 2.dp)) {
        Text("${onLights.size}/${g.lights.size} on", color = TextDim, fontSize = 10.sp)
        Slider(
            value = briDrag ?: avgBri / 254f,
            onValueChange = { briDrag = it },
            onValueChangeFinished = {
                briDrag?.let { vm.setGroupBri(gid, (it * 254).roundToInt()) }
                briDrag = null
            },
            modifier = Modifier.weight(1f).padding(horizontal = 8.dp).height(18.dp),
            colors = SliderDefaults.colors(thumbColor = Accent, activeTrackColor = Accent, inactiveTrackColor = Surface2),
        )
        Text("${(((briDrag ?: avgBri / 254f)) * 100).roundToInt()}%", color = TextDim, fontSize = 10.sp)
        TextBtn("On") { vm.setGroup(gid, true) }
        TextBtn("Off") { vm.setGroup(gid, false) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LightGrid(g: HueGroup, lights: Map<String, HueLight>, vm: HueViewModel) {
    FlowRow(
        Modifier.fillMaxWidth().padding(vertical = 6.dp),
        maxItemsInEachRow = 2,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        for (lid in g.lights) {
            val l = lights[lid] ?: continue
            LightCard(lid, l, Modifier.widthIn(min = 160.dp).weight(1f), onToggle = { vm.toggleLight(lid) },
                onPreview = { vm.previewBri(lid, it) }, onCommit = { vm.commitBri(lid, it) })
        }
    }
}

@Composable
private fun LightCard(id: String, l: HueLight, mod: Modifier, onToggle: () -> Unit, onPreview: (Int) -> Unit, onCommit: (Int) -> Unit) {
    val st = l.state
    Column(
        mod
            .clip(RoundedCornerShape(3.dp))
            .background(Surface2)
            .border(1.dp, Border, RoundedCornerShape(3.dp))
            .padding(6.dp),
    ) {
        Box(Modifier.fillMaxWidth().height(14.dp).clip(RoundedCornerShape(2.dp)).background(lightColor(st)))
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 4.dp)) {
            Text(l.name, color = TextC, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            PowerIcon(on = st.on, onClick = onToggle)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("${(st.bri / 254f * 100).roundToInt()}%", color = TextDim, fontSize = 10.sp, modifier = Modifier.width(30.dp))
            Slider(
                value = st.bri / 254f,
                onValueChange = { onPreview((it * 254).roundToInt()) },
                onValueChangeFinished = { onCommit(st.bri) },
                enabled = st.on,
                modifier = Modifier.weight(1f).height(32.dp),
                colors = SliderDefaults.colors(thumbColor = Accent, activeTrackColor = Accent, inactiveTrackColor = Surface),
            )
        }
    }
}

// Power glyph drawn like the web app's SVG: circle arc + stem.
@Composable
private fun PowerIcon(on: Boolean, onClick: () -> Unit) {
    Canvas(
        Modifier
            .size(40.dp)
            .clip(RoundedCornerShape(2.dp))
            .clickable(onClick = onClick)
            .padding(10.dp),
    ) {
        val c = if (on) Accent else TextDimmer
        drawArc(c, -235f, 290f, useCenter = false,
            topLeft = Offset(size.width * 0.1f, size.height * 0.28f),
            size = androidx.compose.ui.geometry.Size(size.width * 0.8f, size.height * 0.8f),
            style = Stroke(width = 1.6.dp.toPx(), cap = StrokeCap.Round))
        drawLine(c, Offset(size.width / 2, 0f), Offset(size.width / 2, size.height * 0.45f),
            strokeWidth = 1.6.dp.toPx(), cap = StrokeCap.Round)
    }
}

// Reserve space for scenes even when a room's light grid needs scrolling.
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SceneArea(vm: HueViewModel, s: app.hueconfig.UiState, gid: String, mod: Modifier) {
    val entries = vm.orderedScenes(gid)
    if (entries.isEmpty()) return
    Text("Scenes", color = TextDim, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 6.dp))
    Box(mod.fillMaxWidth().padding(vertical = 6.dp)) {
        FlowRow(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
            maxItemsInEachRow = 2,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (e in entries) {
                val target = (e as? SceneEntry.Bridge)?.defaultRoom ?: gid
                SceneCard(
                    e, s.lights, s.groups, target, vm,
                    Modifier.widthIn(min = 148.dp).weight(1f),
                    s.selectedScenes[target] == e.id,
                ) { vm.applyEntry(e, target) }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SceneCard(
    e: SceneEntry, lights: Map<String, HueLight>, groups: Map<String, HueGroup>, target: String,
    vm: HueViewModel, mod: Modifier, selected: Boolean, onClick: () -> Unit,
) {
    val (kind, name, segments) = when (e) {
        is SceneEntry.Pal -> Triple("palette", e.palette.name,
            e.palette.colors.map { xyToRgb(it[0], it[1], 180) })
        is SceneEntry.Bridge -> Triple(e.kind, e.scene.name, run {
            val segs = e.scene.lightstates.values.take(12).map { ls ->
                val c = lightstateColor(ls)
                Triple((c.red * 255).roundToInt(), (c.green * 255).roundToInt(), (c.blue * 255).roundToInt())
            }
            // Scenes with no stored lightstates (group scenes, or the
            // progressive fetch hasn't landed yet) borrow the current
            // colours of their member lights so the bar never blanks.
            if (segs.isNotEmpty()) segs else e.scene.lights.take(12).map { lid ->
                val c = lights[lid]?.let { lightColor(it.state) } ?: OffColor
                Triple((c.red * 255).roundToInt(), (c.green * 255).roundToInt(), (c.blue * 255).roundToInt())
            }
        })
    }
    val kindColor = KindColors[kind] ?: TextDim
    Column(
        mod
            .clip(RoundedCornerShape(3.dp))
            .background(if (selected) AccentSoft else Surface2)
            .border(1.dp, if (selected) Accent else Border, RoundedCornerShape(3.dp))
            .clickable(onClick = onClick)
            .padding(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).clip(RoundedCornerShape(3.dp)).background(kindColor))
            Spacer(Modifier.width(5.dp))
            Text(name, color = TextC, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (e is SceneEntry.Bridge && e.rooms.size > 1) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                for (room in e.rooms) {
                    Text(
                        groups[room]?.name ?: room, color = if (target == room) Accent else TextDim, fontSize = 12.sp,
                        modifier = Modifier.background(if (room == e.defaultRoom) AccentSoft else Color.Transparent)
                            .clickable { vm.setSceneRoom(e, room) }.padding(horizontal = 5.dp, vertical = 8.dp),
                    )
                }
                if (e.defaultRoom != null) Text("Auto", color = TextDim, fontSize = 12.sp,
                    modifier = Modifier.clickable { vm.setSceneRoom(e, null) }.padding(8.dp))
            }
        } else {
            val label = if (e is SceneEntry.Bridge) {
                val room = e.rooms.firstOrNull()
                (groups[room]?.name ?: "Individual lights") + if (room != null && room != target) " / Copy on use" else ""
            } else "Palette / Any room"
            Text(label, color = TextDim, fontSize = 11.sp)
        }
        Row(
            Modifier.fillMaxWidth().height(24.dp)
                .padding(top = 3.dp).clip(RoundedCornerShape(2.dp))
                .border(1.dp, Color(0xFF4A5066), RoundedCornerShape(2.dp)),
        ) {
            if (segments.isEmpty()) Box(Modifier.weight(1f).fillMaxSize().background(kindColor))
            else for ((r, g, b) in segments) Box(Modifier.weight(1f).fillMaxSize().background(Color(r, g, b)))
        }
    }
}
