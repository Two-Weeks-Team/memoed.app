"""Run real Swift or JVM caller against every fixed vector, with no extra JSON dependency."""
import json,subprocess,sys,tempfile,os
from pathlib import Path
root=Path(__file__).resolve().parents[2]
mode=sys.argv[1]
command=[str(root/'target/core-swift')] if mode=='swift' else ['java','-Djava.library.path='+str(root/'target/debug'),'-cp',str(root/'target/core-java'),'example.memoed.Consumer']
if mode=='kotlin':
 home=Path(os.environ.get('MEMOED_KOTLIN_HOME',root/'target/tools/kotlinc'))
 command=['java','-Djava.library.path='+str(root/'target/debug'),'-cp',os.pathsep.join([str(root/'target/core-java'),str(root/'target/core-kotlin.jar'),str(home/'lib/kotlin-stdlib.jar')]),'example.memoed.KotlinConsumerKt']
cases=json.loads((root/'fixtures/core/vectors.json').read_text())
with tempfile.TemporaryDirectory() as temp:
 path=Path(temp)/'request.json'
 for c in cases:
  path.write_text(json.dumps(c['input'],ensure_ascii=False),encoding='utf8')
  actual=json.loads(subprocess.check_output(command+[str(path)]))
  assert actual==c['expected'],(mode,c['id'],actual)
print(mode,len(cases),'shared vectors PASS')
