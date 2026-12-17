package app.hueconfig.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hueconfig.HueViewModel
import app.hueconfig.UiState
import app.hueconfig.data.BUTTON_NAMES
import app.hueconfig.data.ButtonConfig
import app.hueconfig.data.EVENT_NAMES
import app.hueconfig.data.HueSensor
import app.hueconfig.data.SHORT_RELEASE
import app.hueconfig.data.arr
import app.hueconfig.data.bool
import app.hueconfig.data.describeAction
import app.hueconfig.data.describeCondition
import app.hueconfig.data.emittedCodes
import app.hueconfig.data.evCodeFor
import app.hueconfig.data.evTypeOf
import app.hueconfig.data.eventRules
import app.hueconfig.data.int
import app.hueconfig.data.lastUsed
import app.hueconfig.data.remoteRules
import app.hueconfig.data.remotesOf
import app.hueconfig.data.str
import kotlinx.serialization.json.JsonObject

// Working state for a button's config pane, seeded from the existing config
// like initBtnCfg in the web app.
private class BtnCfgDraft(existing: ButtonConfig?, defaultGroup: String?) {
    var mode by mutableStateOf(existing?.mode ?: "toggle")
    var sceneId by mutableStateOf(existing?.sceneId)
    var groupId by mutableStateOf(existing?.groupId ?: defaultGroup)
    val cycleScenes = mutableStateListOf<String>().apply { existing?.sceneIds?.let(::addAll) }
    var error by mutableStateOf<String?>(null)
    var confirmClear by mutableStateOf(false)
}

@Composable
fun RemotesScreen(vm: HueViewModel) {
    val s by vm.ui.collectAsState()
    Column(Modifier.fillMaxSize().background(Bg)) {
        HeaderBar(s.lastRefresh, s.loading, s.view, vm::selectView, onRefresh = vm::refresh, onSettings = vm::openSetup)
        s.error?.let {
            Text(it, color = Danger, fontSize = 11.sp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        }
        if (s.sensors.isEmpty() && s.loading) {
            Text("Loading bridge state...", color = TextDim, fontSize = 12.sp, modifier = Modifier.padding(20.dp))
            return@Column
        }
        val remotes = remotesOf(s.sensors).toList()
        if (remotes.isEmpty()) {
            Text("No remotes/switches found.", color = TextDim, fontSize = 12.sp, modifier = Modifier.padding(20.dp))
            return@Column
        }
        var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
        val sel = remotes.firstOrNull { it.first == selectedId } ?: remotes.first()
        RemoteTabs(remotes, sel.first) { selectedId = it }
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp)) {
            RemoteCard(vm, s, sel.first, sel.second)
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun RemoteTabs(remotes: List<Pair<String, HueSensor>>, selectedId: String, onSelect: (String) -> Unit) {
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Spacer(Modifier.width(6.dp))
        for ((id, sensor) in remotes) {
            val sel = id == selectedId
            Row(
                Modifier
                    .clip(RoundedCornerShape(3.dp))
                    .background(if (sel) AccentSoft else Surface2)
                    .border(1.dp, if (sel) Accent else Border, RoundedCornerShape(3.dp))
                    .clickable { onSelect(id) }
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(sensor.name, color = TextC, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                if (sensor.config.bool("reachable") == false) Badge("unreachable", Danger)
                sensor.config.int("battery")?.let { BatteryBadge(it) }
                lastUsed(sensor)?.let { Text(it.rel, color = TextDimmer, fontSize = 9.sp) }
            }
        }
        Spacer(Modifier.width(6.dp))
    }
}

@Composable
private fun Badge(text: String, color: Color) {
    Text(
        text, color = color, fontSize = 9.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier
            .clip(RoundedCornerShape(2.dp))
            .background(color.copy(alpha = 0.15f))
            .padding(horizontal = 4.dp, vertical = 1.dp),
    )
}

@Composable
private fun BatteryBadge(pct: Int) =
    Badge("$pct%", if (pct > 50) Success else if (pct > 15) Warn else Danger)

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RemoteCard(vm: HueViewModel, s: UiState, id: String, sensor: HueSensor) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(3.dp))
            .background(Surface)
            .border(1.dp, Border, RoundedCornerShape(3.dp))
            .padding(8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(sensor.name, color = TextC, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    "${sensor.modelid.ifEmpty { sensor.type }} | id $id",
                    color = TextDimmer, fontSize = 9.sp,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                sensor.config.int("battery")?.let { BatteryBadge(it) }
                if (sensor.config.bool("reachable") == false) Badge("unreachable", Danger)
            }
        }
        lastUsed(sensor)?.let {
            Text(
                "Last: ${listOf(it.desc, it.rel).filter { d -> d.isNotEmpty() }.joinToString(" ")}",
                color = TextDim, fontSize = 9.sp, modifier = Modifier.padding(top = 2.dp),
            )
        }

        val inputs = sensor.capabilities.arr("inputs")
        FlowRow(
            Modifier.fillMaxWidth().padding(top = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for ((i, input) in inputs.withIndex()) {
                ButtonCell(vm, s, id, i + 1, input, Modifier.widthIn(min = 170.dp).weight(1f))
            }
            if (inputs.isEmpty()) {
                Text("No button inputs reported.", color = TextDim, fontSize = 10.sp)
            }
        }

        RemoteRules(vm, s, id)
    }
}

@Composable
private fun RemoteRules(vm: HueViewModel, s: UiState, sensorId: String) {
    val rules = remoteRules(sensorId, s.rules)
    var open by rememberSaveable(sensorId) { mutableStateOf(false) }
    Text(
        "Rules (${rules.size})", color = TextDim, fontSize = 10.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier
            .padding(top = 8.dp)
            .clip(RoundedCornerShape(3.dp))
            .clickable { open = !open }
            .padding(vertical = 3.dp),
    )
    if (!open) return
    if (rules.isEmpty()) {
        Text("No rules", color = TextDimmer, fontSize = 10.sp)
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((rid, r) in rules) {
            RuleItem(vm, s, rid, r)
        }
    }
}

@Composable
private fun RuleItem(vm: HueViewModel, s: UiState, rid: String, r: JsonObject) {
    var confirmDel by rememberSaveable(rid) { mutableStateOf(false) }
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(3.dp))
            .background(Surface2)
            .padding(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Rule $rid", color = TextDimmer, fontSize = 9.sp)
            Spacer(Modifier.width(6.dp))
            Text(r.str("name") ?: "", color = TextDim, fontSize = 10.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Badge(r.str("status") ?: "?", if (r.str("status") == "enabled") Success else Danger)
            if (confirmDel) {
                SmallBtn("Confirm", Danger) { confirmDel = false; vm.deleteRule(rid) }
                SmallBtn("Keep", TextDim) { confirmDel = false }
            } else {
                SmallBtn("Delete", Danger) { confirmDel = true }
            }
        }
        Text(
            "IF ${r.arr("conditions").joinToString(" AND ") { describeCondition(it) }}",
            color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 2.dp),
        )
        Text(
            "THEN ${r.arr("actions").joinToString("; ") { describeAction(it, s.groups, s.lights, s.sensors, s.scenes) }}",
            color = TextDim, fontSize = 9.sp, modifier = Modifier.padding(top = 1.dp),
        )
    }
}

@Composable
private fun SmallBtn(label: String, color: Color, onClick: () -> Unit) {
    Text(
        label, color = color, fontSize = 10.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier
            .clip(RoundedCornerShape(3.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 2.dp),
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ButtonCell(
    vm: HueViewModel, s: UiState, sensorId: String, btnNum: Int, input: JsonObject, mod: Modifier,
) {
    val emitted = emittedCodes(input, btnNum)
    val defaultEv = emitted.firstOrNull { it == evCodeFor(btnNum, SHORT_RELEASE) } ?: emitted.first()
    var selEv by rememberSaveable(sensorId, btnNum) { mutableStateOf<Int?>(null) }
    val cfgDefault = vm.buttonConfig(sensorId, btnNum, evCodeFor(btnNum, SHORT_RELEASE))
    val evCode = selEv ?: cfgDefault?.eventCode ?: defaultEv
    val cfg = vm.buttonConfig(sensorId, btnNum, evCode)
    var cfgOpen by rememberSaveable(sensorId, btnNum) { mutableStateOf(false) }
    var confirmClear by rememberSaveable(sensorId, btnNum, evCode) { mutableStateOf(false) }

    Column(
        mod
            .clip(RoundedCornerShape(3.dp))
            .background(Surface2)
            .border(1.dp, Border, RoundedCornerShape(3.dp))
            .padding(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                BUTTON_NAMES[btnNum] ?: "Button $btnNum",
                color = TextC, fontSize = 11.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f),
            )
            cfg?.let { Badge(if (it.mode == "cycle") "cycle×${it.sceneIds.size}" else it.mode, Accent) }
        }
        cfg?.let { CfgSummary(it, s) }

        // Event rows: emitted codes with rule counts and action summaries.
        for (code in emitted) {
            val evRules = eventRules(sensorId, code, s.rules)
            val evCfg = vm.buttonConfig(sensorId, btnNum, code)
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(top = 3.dp)
                    .clip(RoundedCornerShape(2.dp))
                    .clickable { selEv = code; cfgOpen = true }
                    .padding(2.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Spacer(
                        Modifier
                            .size(5.dp)
                            .clip(RoundedCornerShape(3.dp))
                            .background(if (evRules.isNotEmpty()) Success else TextDimmer),
                    )
                    Spacer(Modifier.width(5.dp))
                    Text(EVENT_NAMES[evTypeOf(code)] ?: "event ${evTypeOf(code)}", color = TextC, fontSize = 10.sp)
                    Spacer(Modifier.width(5.dp))
                    Text("$code", color = TextDimmer, fontSize = 8.sp)
                    if (evRules.isNotEmpty()) {
                        Spacer(Modifier.width(5.dp))
                        Badge("${evRules.size}", TextDim)
                    }
                    if (evCfg != null) {
                        Spacer(Modifier.width(5.dp))
                        Badge(evCfg.mode, Accent)
                    }
                }
                for (a in evRules.values.flatMap { it.arr("actions") }) {
                    Text(
                        describeAction(a, s.groups, s.lights, s.sensors, s.scenes),
                        color = TextDimmer, fontSize = 9.sp,
                        modifier = Modifier.padding(start = 10.dp, top = 1.dp),
                    )
                }
            }
        }

        Row(Modifier.padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            SmallBtn(if (cfg != null) "Reconfigure" else "Configure", Accent) { cfgOpen = !cfgOpen }
            if (cfg != null) {
                if (confirmClear) {
                    SmallBtn("Confirm clear", Danger) {
                        confirmClear = false
                        vm.clearButtonConfig(sensorId, btnNum, evCode)
                    }
                    SmallBtn("Keep", TextDim) { confirmClear = false }
                } else {
                    SmallBtn("Clear", Danger) { confirmClear = true }
                }
            }
        }

        if (cfgOpen) {
            BtnCfgPane(vm, s, sensorId, btnNum, emitted, evCode, cfg) { selEv = it }
        }
    }
}

@Composable
private fun CfgSummary(cfg: ButtonConfig, s: UiState) {
    val text = when (cfg.mode) {
        "toggle" -> "Toggle · ${s.groups[cfg.groupId]?.name ?: cfg.groupId}"
        "scene" -> "Scene · ${s.scenes[cfg.sceneId]?.name ?: cfg.sceneId}"
        "cycle" -> "Cycle (${cfg.sceneIds.size}): " + cfg.sceneIds.joinToString(" -> ") { s.scenes[it]?.name ?: it }
        else -> cfg.mode
    }
    Text(text, color = Accent, fontSize = 9.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BtnCfgPane(
    vm: HueViewModel, s: UiState, sensorId: String, btnNum: Int,
    emitted: List<Int>, evCode: Int, cfg: ButtonConfig?, onSelectEvent: (Int) -> Unit,
) {
    // Rebuild the draft whenever the selected event or stored config changes.
    val defaultGroup = s.groups.entries.firstOrNull { it.value.type != "Entertainment" }?.key
    val draft = remember(sensorId, btnNum, evCode, cfg) { BtnCfgDraft(cfg, defaultGroup) }

    Column(
        Modifier
            .fillMaxWidth()
            .padding(top = 4.dp)
            .clip(RoundedCornerShape(3.dp))
            .background(Surface)
            .border(1.dp, Border, RoundedCornerShape(3.dp))
            .padding(6.dp),
    ) {
        Text("Event", color = TextDimmer, fontSize = 9.sp)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            for (code in emitted) Chip(EVENT_NAMES[evTypeOf(code)] ?: "$code", code == evCode) {
                onSelectEvent(code)
            }
        }
        Text("Mode", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            for (m in listOf("toggle", "scene", "cycle")) Chip(m, draft.mode == m) { draft.mode = m }
        }

        when (draft.mode) {
            "toggle" -> {
                Text("Room", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    for ((gid, g) in s.groups) {
                        if (g.type == "Entertainment") continue
                        Chip(g.name, draft.groupId == gid) { draft.groupId = gid }
                    }
                }
            }
            "scene" -> {
                Text("Scene", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp))
                SceneList(s, draft.sceneId) { draft.sceneId = it }
            }
            "cycle" -> {
                Text("Room", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    for ((gid, g) in s.groups) {
                        if (g.type == "Entertainment") continue
                        Chip(g.name, draft.groupId == gid) { draft.groupId = gid }
                    }
                }
                Text("Cycle order", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp))
                if (draft.cycleScenes.isEmpty()) {
                    Text("No scenes added yet.", color = TextDimmer, fontSize = 9.sp)
                }
                for ((i, sid) in draft.cycleScenes.withIndex()) {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp)) {
                        Text("${i + 1}", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.width(12.dp))
                        Text(
                            s.scenes[sid]?.name ?: sid, color = TextC, fontSize = 10.sp,
                            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                        )
                        SmallBtn("↑", TextDim) { if (i > 0) draft.cycleScenes.add(i - 1, draft.cycleScenes.removeAt(i)) }
                        SmallBtn("↓", TextDim) { if (i < draft.cycleScenes.size - 1) draft.cycleScenes.add(i + 1, draft.cycleScenes.removeAt(i)) }
                        SmallBtn("×", Danger) { draft.cycleScenes.removeAt(i) }
                    }
                }
                Text("Add scene", color = TextDimmer, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp))
                SceneList(s, null) { if (it !in draft.cycleScenes) draft.cycleScenes.add(it) }
            }
        }

        draft.error?.let { Text(it, color = Danger, fontSize = 9.sp, modifier = Modifier.padding(top = 4.dp)) }
        Row(Modifier.padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            SmallBtn("Save", Success) {
                when (draft.mode) {
                    "scene" -> if (draft.sceneId == null) { draft.error = "Pick a scene."; return@SmallBtn }
                    "cycle" -> {
                        if (draft.cycleScenes.isEmpty()) { draft.error = "Add at least one scene to the cycle list."; return@SmallBtn }
                        if (draft.cycleScenes.any { sid -> s.scenes[sid]?.group?.let { it != draft.groupId } == true }) {
                            draft.error = "All group scenes in a cycle must belong to the selected room."
                            return@SmallBtn
                        }
                    }
                }
                vm.saveButtonConfig(sensorId, btnNum, evCode, draft.mode, draft.sceneId, draft.groupId, draft.cycleScenes.toList())
            }
        }
    }
}

@Composable
private fun Chip(label: String, selected: Boolean, onClick: () -> Unit) {
    Text(
        label, color = if (selected) TextC else TextDim, fontSize = 10.sp,
        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(3.dp))
            .background(if (selected) AccentSoft else Surface2)
            .border(1.dp, if (selected) Accent else Border, RoundedCornerShape(3.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 7.dp, vertical = 3.dp),
    )
}

@Composable
private fun SceneList(s: UiState, selected: String?, onPick: (String) -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(top = 2.dp)
            .height(150.dp)
            .clip(RoundedCornerShape(3.dp))
            .border(1.dp, Border, RoundedCornerShape(3.dp))
            .verticalScroll(rememberScrollState())
            .padding(2.dp),
    ) {
        for ((sid, sc) in s.scenes) {
            val gname = sc.group?.let { s.groups[it]?.name }
            Text(
                sc.name + (gname?.let { " · $it" } ?: ""),
                color = if (sid == selected) TextC else TextDim, fontSize = 10.sp,
                fontWeight = if (sid == selected) FontWeight.SemiBold else FontWeight.Normal,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(2.dp))
                    .background(if (sid == selected) AccentSoft else Color.Transparent)
                    .clickable { onPick(sid) }
                    .padding(horizontal = 6.dp, vertical = 3.dp),
            )
        }
    }
}
