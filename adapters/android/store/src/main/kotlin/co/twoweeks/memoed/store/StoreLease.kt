package co.twoweeks.memoed.store

import java.io.File
import java.io.RandomAccessFile
import java.nio.channels.FileChannel
import java.nio.channels.FileLock

/** One shared file lease per JVM/root; maintenance upgrades only when every
 * other Store instance/process has closed. No Source data enters the lock. */
internal class StoreLease private constructor(private val path: String,private val entry: Entry) : AutoCloseable {
    private class Entry(val channel: FileChannel,var lock: FileLock,var references: Int=1,var exclusive: Boolean=false)
    private var closed=false
    companion object {
        private val guard=Any();private val entries=mutableMapOf<String,Entry>()
        fun acquire(root: File): StoreLease = synchronized(guard) {
            val path=File(root,"coordinator.lock").canonicalPath
            entries[path]?.let { requireStore(!it.exclusive&&it.lock.isValid,"STORE_MAINTENANCE_BUSY");it.references++;return@synchronized StoreLease(path,it) }
            val channel=RandomAccessFile(path,"rw").channel
            try { val lock=channel.tryLock(0,Long.MAX_VALUE,true) ?: throw StoreException("STORE_MAINTENANCE_BUSY");val entry=Entry(channel,lock);entries[path]=entry;StoreLease(path,entry) }
            catch(e:Exception) { channel.close();throw e }
        }
    }
    fun exclusive() = synchronized(guard) {
        requireStore(!closed&&entry.references==1,"STORE_PEERS_STILL_OPEN")
        entry.lock.release()
        try {
            val exclusive=entry.channel.tryLock() ?: throw StoreException("STORE_PEERS_STILL_OPEN")
            entry.lock=exclusive;entry.exclusive=true
        } catch(error:Exception) {
            try { entry.lock=entry.channel.tryLock(0,Long.MAX_VALUE,true) ?: throw StoreException("STORE_MAINTENANCE_BUSY") }
            catch(restore:Exception) { entry.exclusive=true;error.addSuppressed(restore) }
            throw error
        }
    }
    fun assertHeld() = synchronized(guard) { requireStore(!closed&&entry.lock.isValid,"STORE_MAINTENANCE_BUSY") }
    fun shared() = synchronized(guard) {
        if(!closed&&entry.exclusive) { entry.lock.release();entry.lock=entry.channel.tryLock(0,Long.MAX_VALUE,true) ?: throw StoreException("STORE_MAINTENANCE_BUSY");entry.exclusive=false }
    }
    override fun close() = synchronized(guard) {
        if(!closed) { closed=true;entry.references--;if(entry.references==0) { if(entry.lock.isValid)entry.lock.release();entry.channel.close();entries.remove(path) } }
    }
}
