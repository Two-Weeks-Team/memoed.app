package example.memoed
import java.io.File
fun main(args: Array<String>) {
    val result = checkMemoed(File(args.single()).readText(Charsets.UTF_8))
    print(result)
}
