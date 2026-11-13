#include <jni.h>
#include <stdlib.h>
#include "../native/memoed.h"
static void fail(JNIEnv *env, const char *type, const char *message) {
    jclass c=(*env)->FindClass(env,type);
    if(c) { (*env)->ThrowNew(env,c,message); (*env)->DeleteLocalRef(env,c); }
}
JNIEXPORT jbyteArray JNICALL Java_example_memoed_MemoedCore_process(JNIEnv *env,jclass cls,jbyteArray input) {
    (void)cls;
    if(!input) { fail(env,"java/lang/IllegalArgumentException","null input");return NULL; }
    jsize len=(*env)->GetArrayLength(env,input);
    if((size_t)len>MEMOED_MAX_INPUT_BYTES) { fail(env,"java/lang/IllegalArgumentException","input_too_large");return NULL; }
    /* Copy only for this call. Never hold a Java critical array across Rust allocation. */
    uint8_t *bytes=(uint8_t*)malloc(len ? (size_t)len : 1);
    if(!bytes) { fail(env,"java/lang/OutOfMemoryError","input allocation");return NULL; }
    (*env)->GetByteArrayRegion(env,input,0,len,(jbyte*)bytes);
    if((*env)->ExceptionCheck(env)) {free(bytes);return NULL;}
    memoed_result_v1 required=memoed_process_v1(bytes,(size_t)len,NULL,0);
    if(required.status!=3 || required.len>MEMOED_MAX_OUTPUT_BYTES) {
        free(bytes);fail(env,"java/lang/IllegalStateException","native sizing failure");return NULL;
    }
    uint8_t *output=(uint8_t*)malloc(required.len);
    if(!output) { free(bytes);fail(env,"java/lang/OutOfMemoryError","output allocation");return NULL; }
    memoed_result_v1 result=memoed_process_v1(bytes,(size_t)len,output,required.len);
    free(bytes);
    if(result.status!=0) {free(output);fail(env,"java/lang/IllegalStateException","native call failure");return NULL;}
    jbyteArray answer=(*env)->NewByteArray(env,(jsize)result.len);
    if(answer) (*env)->SetByteArrayRegion(env,answer,0,(jsize)result.len,(const jbyte*)output);
    free(output);return answer;
}
