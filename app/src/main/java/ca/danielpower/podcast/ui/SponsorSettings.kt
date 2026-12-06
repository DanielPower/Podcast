package ca.danielpower.podcast.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import ca.danielpower.podcast.data.UnauthorizedException
import ca.danielpower.podcast.repository
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch

/**
 * The Sponsor skipping section of Settings. It only exists in builds made with a server URL, and the
 * URL isn't shown: all there is to type is the token.
 */
@Composable
fun SponsorSettings(skipSponsors: Boolean, onSkipSponsors: (Boolean) -> Unit) {
    val context = LocalContext.current
    val repository = context.repository
    val server = repository.sponsorServer
    if (server.baseUrl == null) return
    val connection by server.connection.collectAsStateWithLifecycle()
    val waiting by remember(connection.connected) {
        if (connection.connected) repository.observeWaitingForServer() else flowOf(0)
    }.collectAsStateWithLifecycle(0)
    val scope = rememberCoroutineScope()
    val colors = MaterialTheme.colorScheme

    SettingsSection("Sponsor skipping")
    if (!connection.connected) {
        var token by remember { mutableStateOf("") }
        var error by remember { mutableStateOf<String?>(null) }
        var busy by remember { mutableStateOf(false) }
        val connect = {
            if (token.isNotBlank() && !busy) {
                busy = true
                error = null
                scope.launch {
                    error = try {
                        repository.connectSponsorServer(token)
                        null
                    } catch (e: UnauthorizedException) {
                        "That token wasn't accepted"
                    } catch (e: Exception) {
                        "Couldn't reach the server"
                    }
                    busy = false
                }
            }
        }
        Column(Modifier.padding(horizontal = SideMargin), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Hint("Your server finds sponsor reads in new episodes. Episodes then download from it so the times match.")
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("API token", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                BasicTextField(
                    value = token,
                    onValueChange = {
                        token = it
                        error = null
                    },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { connect() }),
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
                    cursorBrush = SolidColor(colors.primary),
                    decorationBox = { field ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .height(44.dp)
                                .clip(PaperShape)
                                .border(1.dp, if (error != null) colors.error else colors.outline, PaperShape)
                                .background(MaterialTheme.podcastColors.raised)
                                .padding(horizontal = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (token.isEmpty()) {
                                Text("Paste your token", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
                            }
                            field()
                        }
                    },
                )
                error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.error) }
            }
            PrimaryButton(onClick = connect, enabled = token.isNotBlank() && !busy, modifier = Modifier.fillMaxWidth().height(44.dp)) {
                if (busy) {
                    CircularProgressIndicator(Modifier.size(18.dp), color = colors.surface, strokeWidth = 2.dp)
                } else {
                    Text("Connect")
                }
            }
            Hint("Stored encrypted on this phone. Episodes already downloaded stay as they are.")
        }
    } else {
        Column(Modifier.padding(horizontal = SideMargin), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Default.Check, contentDescription = null, tint = MaterialTheme.podcastColors.done, modifier = Modifier.size(18.dp))
                Text(
                    "Connected as ${connection.userName}",
                    style = MaterialTheme.typography.bodyLarge,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.podcastColors.done,
                )
            }
            val synced = buildList {
                connection.subscriptions?.let { add("${podcastCount(it)} synced") }
                connection.lastSyncAt?.let { add("checked ${ago(it)}") }
            }
            if (synced.isNotEmpty()) Hint(synced.joinToString(" · "))
            if (waiting > 0) Hint(if (waiting == 1) "1 episode waiting on the server" else "$waiting episodes waiting on the server")
        }
    }
    if (connection.connected) {
        SettingRow("Skip sponsors", onClick = { onSkipSponsors(!skipSponsors) }) {
            PaperSwitch(skipSponsors, onSkipSponsors)
        }
        Column(Modifier.padding(horizontal = SideMargin), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(
                onClick = { scope.launch { repository.disconnectSponsorServer() } },
                shape = PaperShape,
                border = BorderStroke(1.dp, colors.error),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.error),
                modifier = Modifier.fillMaxWidth().height(44.dp),
            ) {
                Text("Disconnect")
            }
            Hint("Disconnecting forgets the token. New episodes then download from the podcast directly, without sponsor data.")
        }
    }
}

@Composable
private fun Hint(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
private fun ago(at: Long): String {
    val minutes = (System.currentTimeMillis() - at) / 60_000
    return when {
        minutes < 1 -> "just now"
        minutes < 60 -> "$minutes min ago"
        minutes < 48 * 60 -> "${minutes / 60} h ago"
        else -> "${minutes / (24 * 60)} days ago"
    }
}
