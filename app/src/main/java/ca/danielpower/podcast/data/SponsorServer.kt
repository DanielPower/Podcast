package ca.danielpower.podcast.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import ca.danielpower.podcast.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** What Settings shows about the sponsor server. */
data class ServerConnection(
    /** The build has a server, so the Settings section shows at all. */
    val available: Boolean,
    /** The user name the token belongs to, once connected. */
    val userName: String? = null,
    val subscriptions: Int? = null,
    val lastSyncAt: Long? = null,
) {
    val connected get() = userName != null
}

/** One episode as the server sees it. Paths are relative to the server's URL. */
data class ServerEpisode(
    val id: Long?,
    val status: String,
    val audioPath: String?,
    val audioBytes: Long?,
    val chaptersPath: String?,
    val error: String?,
) {
    val audioReady get() = audioPath != null
    /** The server gave up on getting the audio. */
    val failed get() = status == "failed" || status == "unknown"
    val chaptersReady get() = chaptersPath != null
    val analysisFailed get() = status == "analysis_failed"
}

/** A chapter from the server, with times in milliseconds. */
data class ServerChapter(val startMs: Long, val title: String, val url: String?, val imageUrl: String?, val isAd: Boolean)

class UnauthorizedException : IOException("The server didn't accept the token")

/**
 * The sponsor server (server/ in this repo): it keeps a copy of each episode and finds its sponsor
 * reads. Its URL is fixed at build time; the API token is entered in Settings and kept encrypted
 * with a key from the Android Keystore, so it never ships in the APK.
 */
class SponsorServer(context: Context, client: OkHttpClient) {
    val baseUrl: String? = BuildConfig.SPONSOR_SERVER_URL.trim().trimEnd('/').ifEmpty { null }

    private val prefs = context.getSharedPreferences("sponsor_server", Context.MODE_PRIVATE)
    private val client = client.newBuilder().build()
    private val state = MutableStateFlow(readConnection())
    val connection: StateFlow<ServerConnection> = state.asStateFlow()

    /** Episodes come from the server: there is one, and a token for it. */
    val enabled: Boolean get() = baseUrl != null && token() != null

    private fun readConnection() = ServerConnection(
        available = baseUrl != null,
        userName = prefs.getString(KEY_USER, null)?.takeIf { prefs.contains(KEY_TOKEN) },
        subscriptions = prefs.getInt(KEY_SUBSCRIPTIONS, -1).takeIf { it >= 0 },
        lastSyncAt = prefs.getLong(KEY_LAST_SYNC, 0).takeIf { it > 0 },
    )

    /** Checks [token] with the server and, if it's accepted, keeps it. Throws if not. */
    suspend fun connect(token: String) {
        val trimmed = token.trim()
        val me = get("/v1/me", trimmed)
        prefs.edit()
            .putString(KEY_TOKEN, encrypt(trimmed))
            .putString(KEY_USER, me.getString("name"))
            .putInt(KEY_SUBSCRIPTIONS, me.optInt("subscriptions", 0))
            .apply()
        state.value = readConnection()
    }

    fun disconnect() {
        prefs.edit().clear().apply()
        state.value = readConnection()
    }

    /** Replaces the user's subscriptions on the server with [feedUrls]. */
    suspend fun syncSubscriptions(feedUrls: List<String>) {
        val body = JSONObject().put("feeds", JSONArray(feedUrls.map { JSONObject().put("url", it) }))
        val result = send("PUT", "/v1/subscriptions", body)
        prefs.edit()
            .putInt(KEY_SUBSCRIPTIONS, result.optInt("subscriptions", feedUrls.size))
            .putLong(KEY_LAST_SYNC, System.currentTimeMillis())
            .apply()
        state.value = readConnection()
    }

    /** Asks the server for an episode's audio. Null if the server can't find the episode in the feed. */
    suspend fun request(feedUrl: String, guid: String): ServerEpisode? = try {
        parseEpisode(send("POST", "/v1/episodes/request", JSONObject().put("feedUrl", feedUrl).put("guid", guid)))
    } catch (e: NotFoundException) {
        null
    }

    suspend fun lookup(items: List<Pair<String, String>>): List<ServerEpisode> {
        val out = mutableListOf<ServerEpisode>()
        for (batch in items.chunked(200)) {
            val array = JSONArray(batch.map { (feedUrl, guid) -> JSONObject().put("feedUrl", feedUrl).put("guid", guid) })
            val result = send("POST", "/v1/episodes/lookup", JSONObject().put("items", array)).getJSONArray("items")
            for (i in 0 until result.length()) out += parseEpisode(result.getJSONObject(i))
        }
        return out
    }

    suspend fun chapters(path: String): List<ServerChapter> {
        val array = get(path, null).optJSONArray("chapters") ?: return emptyList()
        return (0 until array.length()).map { i ->
            val c = array.getJSONObject(i)
            ServerChapter(
                startMs = (c.getDouble("startTime") * 1000).toLong(),
                title = c.optString("title", ""),
                url = c.optString("url").ifEmpty { null },
                imageUrl = c.optString("img").ifEmpty { null },
                isAd = c.optBoolean("ad", false),
            )
        }
    }

    /** A request for a file on the server, carrying the token. */
    fun fileRequest(path: String): Request.Builder =
        Request.Builder().url(baseUrl + path).header("Authorization", "Bearer ${token() ?: throw UnauthorizedException()}")

    private fun parseEpisode(json: JSONObject) = ServerEpisode(
        id = if (json.isNull("id")) null else json.getLong("id"),
        status = json.getString("status"),
        audioPath = json.optJSONObject("audio")?.getString("url"),
        audioBytes = json.optJSONObject("audio")?.optLong("bytes"),
        chaptersPath = json.optJSONObject("chapters")?.getString("url"),
        error = json.optString("error").ifEmpty { null }.takeUnless { json.isNull("error") },
    )

    private class NotFoundException : IOException("Not found")

    private suspend fun get(path: String, tokenOverride: String?): JSONObject = call(Request.Builder().get(), path, tokenOverride)

    private suspend fun send(method: String, path: String, body: JSONObject): JSONObject =
        call(Request.Builder().method(method, body.toString().toRequestBody(JSON)), path, null)

    private suspend fun call(builder: Request.Builder, path: String, tokenOverride: String?): JSONObject = withContext(Dispatchers.IO) {
        val base = baseUrl ?: throw IOException("No sponsor server in this build")
        val token = tokenOverride ?: token() ?: throw UnauthorizedException()
        val request = builder.url(base + path).header("Authorization", "Bearer $token").build()
        client.newCall(request).execute().use { response ->
            when {
                response.code == 401 -> throw UnauthorizedException()
                response.code == 404 -> throw NotFoundException()
                !response.isSuccessful -> throw IOException("Server returned HTTP ${response.code}")
            }
            JSONObject(response.body!!.string())
        }
    }

    private fun token(): String? = prefs.getString(KEY_TOKEN, null)?.let { decrypt(it) }

    // Token encryption: AES-GCM with a key that never leaves the Keystore.

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    private fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val sealed = cipher.iv + cipher.doFinal(plain.toByteArray())
        return Base64.encodeToString(sealed, Base64.NO_WRAP)
    }

    /** Null if the stored token can't be read (for example, after the app's data was restored to another phone). */
    private fun decrypt(stored: String): String? = try {
        val sealed = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed, 0, IV_BYTES))
        String(cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES))
    } catch (e: Exception) {
        null
    }

    private companion object {
        const val KEY_TOKEN = "token"
        const val KEY_USER = "user"
        const val KEY_SUBSCRIPTIONS = "subscriptions"
        const val KEY_LAST_SYNC = "last_sync"
        const val KEY_ALIAS = "sponsor_server_token"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        val JSON = "application/json".toMediaType()
    }
}
